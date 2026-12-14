function getClientIp(req) {
  const cfIp = req.headers["cf-connecting-ip"];
  if (cfIp) return String(cfIp).trim();

  const realIp = req.headers["x-real-ip"];
  if (realIp) return String(realIp).trim();

  const forwardedFor = req.headers["x-forwarded-for"];
  if (forwardedFor) {
    const candidates = String(forwardedFor)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (candidates.length > 0) return candidates[0];
  }

  if (req.ip && req.ip !== "::1" && req.ip !== "::ffff:127.0.0.1")
    return String(req.ip).replace(/^::ffff:/, "");

  const remoteAddress =
    req.connection?.remoteAddress || req.socket?.remoteAddress;
  if (remoteAddress?.startsWith("::ffff:")) return remoteAddress.substring(7);
  return remoteAddress || "unknown";
}

function sanitizeSessionUser(user) {
  return {
    username: user.username,
    role: user.role,
    card: user.card || null,
    accountLimit: user.accountLimit,
    mustChangePassword: user.mustChangePassword === true,
  };
}

function registerAdminAuthRoutes({
  app,
  logger,
  userStore,
  requireAdminToken,
  createAdminSession,
  updateAdminSessions,
  invalidateAdminSessions = () => {},
}) {
  app.post("/api/login", (req, res) => {
    try {
      const username = String(req.body?.username ?? "").trim();
      const password = String(req.body?.password ?? "");
      const ip = getClientIp(req);
      const userAgent = req.headers["user-agent"] || "";

      if (!username || !password) {
        return res.status(401).json({ ok: false, error: "请输入用户名和密码" });
      }

      const validationResult = userStore.validateUser(username, password, ip);
      if (validationResult && validationResult.error) {
        const status =
          validationResult.error === "rate_limit"
            ? 429
            : validationResult.error === "locked"
              ? 423
              : 401;
        logger.warn("登录失败", {
          username,
          error: validationResult.error,
          ip,
          message: validationResult.message,
        });
        userStore.addLoginLog(
          "login_failed",
          username,
          validationResult.error,
          ip,
          userAgent,
        );
        return res.status(status).json({
          ok: false,
          error: validationResult.message,
          errorType: validationResult.error,
          remainingMs: validationResult.remainingMs,
        });
      }

      if (!validationResult) {
        logger.warn("登录失败", {
          username,
          ip,
          reason: "invalid_credentials",
        });
        userStore.addLoginLog(
          "login_failed",
          username,
          "invalid_credentials",
          ip,
          userAgent,
        );
        return res.status(401).json({ ok: false, error: "用户名或密码错误" });
      }

      if (userStore.isUserBannedState(validationResult)) {
        logger.warn("登录拒绝", { username, reason: "banned" });
        userStore.addLoginLog(
          "login_failed",
          username,
          "banned",
          ip,
          userAgent,
        );
        return res.status(403).json({
          ok: false,
          error: "账号已被封禁，请联系管理员",
          errorType: "banned",
        });
      }

      const expired = userStore.isUserExpiredState(validationResult);
      userStore.addLoginLog("login_success", username, null, ip, userAgent);
      const sessionUser = sanitizeSessionUser(validationResult);
      const token = createAdminSession(sessionUser);
      return res.json({
        ok: true,
        data: {
          token,
          role: sessionUser.role,
          card: sessionUser.card,
          accountLimit:
            sessionUser.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT || 1,
          user: { username: sessionUser.username },
          mustChangePassword: sessionUser.mustChangePassword,
          expired,
        },
      });
    } catch (error) {
      logger.error("登录处理异常", { error: error?.message || String(error) });
      return res.status(500).json({ ok: false, error: "登录处理异常，请稍后重试" });
    }
  });

  app.post("/api/register", (req, res) => {
    try {
      const ip = getClientIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }
      const username = String(req.body?.username ?? "").trim();
      const password = String(req.body?.password ?? "");
      const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
      if (!username || !password || !cardCode) {
        return res.status(400).json({ ok: false, error: "请填写完整信息" });
      }

      const result = userStore.registerUser(username, password, cardCode);
      if (!result.ok) return res.status(400).json(result);
      userStore.addLoginLog(
        "register",
        username,
        null,
        ip,
        req.headers["user-agent"] || "",
      );
      res.json({ ok: true, data: result.user });
    } catch (error) {
      logger.error("注册处理异常", { error: error?.message || String(error) });
      return res.status(500).json({ ok: false, error: "注册失败，请稍后重试" });
    }
  });

  app.get("/api/card/info/:code", (req, res) => {
    try {
      const ip = getClientIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }

      const code = userStore.normalizeCardCode(req.params.code);
      const card = userStore
        .getAllCards()
        .find((item) => item.code === code);
      if (!card) {
        return res.status(404).json({ ok: false, error: "卡密不存在" });
      }
      if (!card.enabled) {
        return res.status(400).json({ ok: false, error: "卡密已被禁用" });
      }
      if (card.usedBy) {
        return res.status(400).json({ ok: false, error: "卡密已被使用" });
      }

      res.json({
        ok: true,
        data: {
          type: card.type || "time",
          days: card.days,
          value: card.value,
          durationValue: card.durationValue,
          durationUnit: card.durationUnit,
          durationMs: card.durationMs,
          isPermanent: card.isPermanent === true || card.days === -1,
          description: card.description,
        },
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/user/renew", requireAdminToken, (req, res) => {
    try {
      const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
      const username = req.currentUser?.username;
      if (!username) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      if (!cardCode) {
        return res.status(400).json({ ok: false, error: "请提供卡密" });
      }

      const result = userStore.renewUser(username, cardCode);
      if (!result.ok) return res.status(400).json(result);

      updateAdminSessions(
        (session) => session.username === username,
        (session) => {
          session.card = result.card;
          session.accountLimit = result.accountLimit;
        },
      );
      userStore.addLoginLog(
        "renew",
        username,
        null,
        getClientIp(req),
        req.headers["user-agent"] || "",
      );
      res.json({
        ok: true,
        data: {
          card: result.card,
          accountLimit: result.accountLimit,
          cardType: result.cardType,
          expired: false,
        },
      });
    } catch (error) {
      logger.error("续费处理异常", { error: error?.message || String(error) });
      res.status(500).json({ ok: false, error: "续费失败，请稍后重试" });
    }
  });

  app.post("/api/public/renew", (req, res) => {
    try {
      const ip = getClientIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }

      const username = String(req.body?.username ?? "").trim();
      const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
      if (!username) {
        return res.status(400).json({ ok: false, error: "请提供用户名" });
      }
      if (!cardCode) {
        return res.status(400).json({ ok: false, error: "请提供卡密" });
      }

      const result = userStore.renewUser(username, cardCode);
      if (!result.ok) return res.status(400).json(result);

      logger.info("公开续费成功", { username, cardType: result.cardType, ip });
      userStore.addLoginLog(
        "renew",
        username,
        null,
        ip,
        req.headers["user-agent"] || "",
      );
      res.json({
        ok: true,
        data: {
          card: result.card,
          accountLimit: result.accountLimit,
          cardType: result.cardType,
        },
      });
    } catch (error) {
      logger.error("公开续费失败", { error: error.message });
      res.status(500).json({ ok: false, error: "续费失败，请稍后重试" });
    }
  });

  app.post("/api/public/reset-password/verify", (req, res) => {
    try {
      const ip = getClientIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }

      const username = String(req.body?.username ?? "").trim();
      const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
      if (!username || !cardCode) {
        return res.status(400).json({ ok: false, error: "请提供用户名和卡密" });
      }

      const result = userStore.verifyCardOwnership(username, cardCode);
      if (!result.ok) return res.status(400).json(result);
      res.json({ ok: true });
    } catch (error) {
      logger.error("找回密码验证失败", { error: error.message });
      res.status(500).json({ ok: false, error: "验证失败，请稍后重试" });
    }
  });

  app.post("/api/public/reset-password/confirm", (req, res) => {
    try {
      const ip = getClientIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }

      const username = String(req.body?.username ?? "").trim();
      const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
      const newPassword = String(req.body?.newPassword ?? "");
      if (!username || !cardCode || !newPassword) {
        return res
          .status(400)
          .json({ ok: false, error: "请提供用户名、卡密和新密码" });
      }

      const result = userStore.resetPasswordByCard(
        username,
        cardCode,
        newPassword,
      );
      if (!result.ok) return res.status(400).json(result);

      // 重置密码后吊销该用户的全部历史会话
      invalidateAdminSessions((session) => session.username === username);
      logger.info("找回密码重置成功", { username, ip });
      userStore.addLoginLog(
        "reset_password",
        username,
        null,
        ip,
        req.headers["user-agent"] || "",
      );
      res.json({ ok: true, message: result.message });
    } catch (error) {
      logger.error("找回密码重置失败", { error: error.message });
      res.status(500).json({ ok: false, error: "重置失败，请稍后重试" });
    }
  });

  app.post("/api/user/change-password", requireAdminToken, (req, res) => {
    try {
      const oldPassword = String(req.body?.oldPassword ?? "");
      const newPassword = String(req.body?.newPassword ?? "");
      const username = req.currentUser?.username;
      if (!username) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      if (!oldPassword || !newPassword) {
        return res.status(400).json({ ok: false, error: "请提供原密码和新密码" });
      }

      const result = userStore.changePassword(username, oldPassword, newPassword);
      if (result.ok) {
        invalidateAdminSessions((session) => session.username === username);
      }
      res.json(result);
    } catch (error) {
      logger.error("修改密码失败", { error: error.message });
      res.status(500).json({ ok: false, error: "修改密码失败，请稍后重试" });
    }
  });
}

module.exports = { registerAdminAuthRoutes };
