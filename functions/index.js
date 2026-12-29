const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

const TELEGRAM_BOT_TOKEN = defineSecret("TELEGRAM_BOT_TOKEN");
const TELEGRAM_ADMIN_CHAT_ID = defineSecret("TELEGRAM_ADMIN_CHAT_ID");
const TIMEWALL_POSTBACK_SECRET = defineSecret("TIMEWALL_POSTBACK_SECRET");

const MIN_WITHDRAW = 10000;
const REFERRAL_RATE = 0.1;

async function sendTelegramMessage(token, chatId, text, replyMarkup = null) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram sendMessage failed: ${errText}`);
  }
}

async function answerCallbackQuery(token, callbackQueryId, text) {
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text })
  });
}

// 1) إنشاء طلب سحب وإرسال رسالة موافقة لك قبل الخصم
exports.requestWithdrawal = onCall(
  { secrets: [TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_CHAT_ID], region: "europe-west1" },
  async (request) => {
    const auth = request.auth;
    if (!auth) throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً.");
    if (!auth.token?.email_verified) {
      throw new HttpsError("failed-precondition", "يجب تفعيل البريد الإلكتروني أولاً.");
    }

    const method = String(request.data?.method || "").trim();
    const account = String(request.data?.account || "").trim();
    const allowedMethods = ["paypal", "usdt", "giftcard"];

    if (!allowedMethods.includes(method)) {
      throw new HttpsError("invalid-argument", "وسيلة السحب غير مدعومة.");
    }
    if (!account || account.length > 160) {
      throw new HttpsError("invalid-argument", "بيانات حساب الاستلام غير صالحة.");
    }

    const uid = auth.uid;
    const userRef = db.collection("users").doc(uid);
    const withdrawalRef = db.collection("withdrawals").doc();
    const approvalToken = crypto.randomBytes(12).toString("hex");

    const userSnap = await userRef.get();
    if (!userSnap.exists) throw new HttpsError("not-found", "ملف المستخدم غير موجود.");
    const userData = userSnap.data();

    if (Number(userData.points || 0) < MIN_WITHDRAW) {
      throw new HttpsError("failed-precondition", "رصيدك أقل من الحد الأدنى للسحب (10,000 نقطة).");
    }

    await withdrawalRef.set({
      uid,
      email: userData.email || auth.token.email || "",
      method,
      account,
      points: MIN_WITHDRAW,
      status: "pending_approval",
      approvalToken,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const botToken = TELEGRAM_BOT_TOKEN.value();
    const adminChatId = TELEGRAM_ADMIN_CHAT_ID.value();

    const msg =
      `<b>طلب سحب جديد - Survey Wallet</b>\n` +
      `الطلب: <code>${withdrawalRef.id}</code>\n` +
      `المستخدم: <code>${uid}</code>\n` +
      `البريد: ${userData.email || "-"}\n` +
      `الوسيلة: <b>${method}</b>\n` +
      `الحساب: <code>${account}</code>\n` +
      `المبلغ: <b>${MIN_WITHDRAW.toLocaleString()} نقطة ($10.00)</b>`;

    await sendTelegramMessage(botToken, adminChatId, msg, {
      inline_keyboard: [
        [
          { text: "✅ موافقة وخصم", callback_data: `approve:${withdrawalRef.id}:${approvalToken}` },
          { text: "❌ رفض", callback_data: `reject:${withdrawalRef.id}:${approvalToken}` }
        ]
      ]
    });

    return { ok: true, withdrawalId: withdrawalRef.id, status: "pending_approval" };
  }
);

// 2) استقبال قرارك من Telegram وتنفيذ الخصم أو الرفض ذرياً
exports.telegramWebhook = onRequest(
  { secrets: [TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_CHAT_ID], region: "europe-west1" },
  async (req, res) => {
    const botToken = TELEGRAM_BOT_TOKEN.value();
    const adminChatId = String(TELEGRAM_ADMIN_CHAT_ID.value());

    const callback = req.body?.callback_query;
    if (!callback) return res.status(200).send("OK");

    const chatId = String(callback.message?.chat?.id || "");
    if (chatId !== adminChatId) {
      await answerCallbackQuery(botToken, callback.id, "غير مصرح.");
      return res.status(200).send("Forbidden");
    }

    const parts = String(callback.data || "").split(":");
    if (parts.length !== 3) return res.status(200).send("OK");

    const [action, withdrawalId, token] = parts;
    const withdrawalRef = db.collection("withdrawals").doc(withdrawalId);

    try {
      const outcome = await db.runTransaction(async (tx) => {
        const wSnap = await tx.get(withdrawalRef);
        if (!wSnap.exists) return "not_found";

        const wData = wSnap.data();
        if (wData.status !== "pending_approval") return `already_${wData.status}`;
        if (wData.approvalToken !== token) return "invalid_token";

        if (action === "reject") {
          tx.update(withdrawalRef, {
            status: "rejected",
            reviewedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          return "rejected";
        }

        if (action === "approve") {
          const userRef = db.collection("users").doc(wData.uid);
          const uSnap = await tx.get(userRef);
          if (!uSnap.exists) return "user_not_found";

          const currentPoints = Number(uSnap.data().points || 0);
          const amount = Number(wData.points || MIN_WITHDRAW);
          if (currentPoints < amount) {
            tx.update(withdrawalRef, {
              status: "insufficient_balance",
              reviewedAt: admin.firestore.FieldValue.serverTimestamp()
            });
            return "insufficient_balance";
          }

          tx.update(userRef, { points: admin.firestore.FieldValue.increment(-amount) });
          tx.update(withdrawalRef, {
            status: "approved",
            approvalToken: admin.firestore.FieldValue.delete(),
            reviewedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          return "approved";
        }

        return "ignored";
      });

      await answerCallbackQuery(botToken, callback.id, `النتيجة: ${outcome}`);
      await sendTelegramMessage(
        botToken,
        adminChatId,
        `تحديث الطلب <code>${withdrawalId}</code>: <b>${outcome}</b>`
      );
      return res.status(200).send("OK");
    } catch (err) {
      console.error(err);
      return res.status(500).send("Error");
    }
  }
);

// 3) استقبال Postback من TimeWall وإضافة النقاط + عمولة الإحالة 10%
exports.timewallPostback = onRequest(
  { secrets: [TIMEWALL_POSTBACK_SECRET], region: "europe-west1" },
  async (req, res) => {
    const secret = req.query.secret || req.body?.secret;
    if (!secret || secret !== TIMEWALL_POSTBACK_SECRET.value()) {
      return res.status(403).send("Forbidden");
    }

    const uid = String(req.query.uid || req.body?.uid || "").trim();
    const txId = String(req.query.tx_id || req.body?.tx_id || "").trim();
    const points = Math.floor(Number(req.query.points || req.body?.points || 0));

    if (!uid || !txId || !Number.isFinite(points) || points <= 0) {
      return res.status(400).send("Bad Request");
    }

    const txRef = db.collection("postbacks").doc(`timewall_${txId}`);
    const userRef = db.collection("users").doc(uid);

    try {
      await db.runTransaction(async (tx) => {
        const existing = await tx.get(txRef);
        if (existing.exists) return;

        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) return;

        tx.set(txRef, {
          provider: "timewall",
          uid,
          points,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        tx.update(userRef, { points: admin.firestore.FieldValue.increment(points) });

        const referredBy = userSnap.data().referredBy;
        const refBonus = Math.floor(points * REFERRAL_RATE);
        if (referredBy && refBonus > 0) {
          const refUserRef = db.collection("users").doc(referredBy);
          tx.update(refUserRef, {
            points: admin.firestore.FieldValue.increment(refBonus),
            referralEarnings: admin.firestore.FieldValue.increment(refBonus)
          });
        }
      });

      return res.status(200).send("OK");
    } catch (err) {
      console.error(err);
      return res.status(500).send("Error");
    }
  }
);
