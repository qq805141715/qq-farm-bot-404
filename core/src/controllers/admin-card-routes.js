function getRequestIp(req) {
  const cfIp = req.headers["cf-connecting-ip"];
  if (cfIp) return String(cfIp).trim();
  const realIp = req.headers["x-real-ip"];
  if (realIp) return String(realIp).trim();
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    const first = String(forwarded)
      .split(",")
      .map((item) => item.trim())
      .find(Boolean);
    if (first) return first;
  }
  const address =
    req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || "unknown";
  return String(address).replace(/^::ffff:/, "");
}

function maskCardCode(code) {
  const value = String(code || "");
  if (value.length <= 6) return value ? "****" : "";
  return `${value.slice(0, 4)}****${value.slice(-2)}`;
}

function registerAdminCardRoutes({
  app,
  requireAdminToken,
  requireAdminRole,
  requireDangerConfirmation,
  userStore,
  adminLogger,
}) {
  app.get("/api/admin/cards", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      res.json({ ok: true, data: userStore.getAllCards() });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/admin/cards", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const body = req.body || {};
      const rawCount = body.count;
      let countNum = 1;
      if (rawCount !== undefined && rawCount !== null && rawCount !== "") {
        countNum = Number(rawCount);
        if (!Number.isFinite(countNum) || !Number.isInteger(countNum) || countNum < 1 || countNum > 100) {
          return res.status(400).json({ ok: false, error: "批量数量必须为 1-100 的整数" });
        }
      }

      const confirmation = countNum > 1 ? "CREATE_CARDS_BATCH" : "CREATE_CARD";
      if (!requireDangerConfirmation(req, res, confirmation)) return;

      const description = String(body.description ?? "").trim();
      const cardType = body.type === "quota" ? "quota" : "time";
      const { days, durationValue, durationUnit, isPermanent, value } = body;

      if (!description) {
        return res.status(400).json({ ok: false, error: "请输入卡密描述" });
      }
      if (description.length > 120) {
        return res.status(400).json({ ok: false, error: "卡密描述不能超过120个字符" });
      }

      const permanentRequested =
        isPermanent === true || Number(days) === -1 || Number(durationValue) === -1;
      const requestedValue = Number(
        cardType === "quota" ? value ?? days : durationValue ?? days,
      );
      if (
        cardType === "time" &&
        !permanentRequested &&
        (!Number.isFinite(requestedValue) || requestedValue <= 0)
      ) {
        return res.status(400).json({ ok: false, error: "时间卡时长必须大于 0，永久卡请使用 -1" });
      }
      if (cardType === "quota" && (!Number.isFinite(requestedValue) || requestedValue <= 0)) {
        return res.status(400).json({ ok: false, error: "额度卡数量必须大于 0" });
      }

      const durationOptions = { durationValue, durationUnit, isPermanent, value };
      if (countNum > 1) {
        const cards = userStore.createCardsBatch(
          description,
          days,
          countNum,
          cardType,
          durationOptions,
        );
        adminLogger.warn("批量创建卡密", {
          admin: req.currentUser?.username || "",
          description,
          count: cards.length,
          type: cardType,
          days: Number(days),
          durationValue: durationValue === undefined ? null : Number(durationValue),
          durationUnit: durationUnit || null,
          isPermanent: permanentRequested,
          confirmation: "CREATE_CARDS_BATCH",
        });
        return res.json({
          ok: true,
          data: cards,
          batch: true,
          count: cards.length,
        });
      }

      const card = userStore.createCard(description, days, cardType, durationOptions);
      adminLogger.info("创建卡密", {
        admin: req.currentUser?.username || "",
        description,
        type: cardType,
        days: Number(days),
        durationValue: durationValue === undefined ? null : Number(durationValue),
        durationUnit: durationUnit || null,
        isPermanent: permanentRequested,
        code: maskCardCode(card?.code),
        confirmation: "CREATE_CARD",
      });
      res.json({ ok: true, data: card });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.post(
    "/api/admin/cards/batch-delete",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "DELETE_CARDS_BATCH")) return;
        const { codes } = req.body || {};
        if (!Array.isArray(codes) || codes.length === 0) {
          return res
            .status(400)
            .json({ ok: false, error: "请提供要删除的卡密列表" });
        }

        const result = userStore.deleteCardsBatch(codes);
        adminLogger.warn("批量删除卡密", {
          admin: req.currentUser?.username || "",
          deleteCount: result.deletedCount ?? 0,
          confirmation: "DELETE_CARDS_BATCH",
        });
        res.json(result);
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post(
    "/api/admin/cards/:code",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "UPDATE_CARD_STATUS")) return;
        const updates = req.body || {};
        if (updates.enabled !== undefined && typeof updates.enabled !== "boolean") {
          return res.status(400).json({ ok: false, error: "enabled 必须为布尔值" });
        }
        if (updates.description !== undefined && !String(updates.description ?? "").trim()) {
          return res.status(400).json({ ok: false, error: "卡密描述不能为空" });
        }
        const code = userStore.normalizeCardCode(req.params.code);
        const card = userStore.updateCard(code, updates);
        if (!card) {
          return res.status(404).json({ ok: false, error: "卡密不存在" });
        }

        adminLogger.warn("更新卡密状态", {
          admin: req.currentUser?.username || "",
          code: maskCardCode(code),
          enabled: card?.enabled !== false,
          confirmation: "UPDATE_CARD_STATUS",
        });
        res.json({ ok: true, data: card });
      } catch (error) {
        res.status(400).json({ ok: false, error: error.message });
      }
    },
  );

  app.delete(
    "/api/admin/cards/:code",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "DELETE_CARD")) return;
        const code = userStore.normalizeCardCode(req.params.code);
        const deleted = userStore.deleteCard(code);
        if (!deleted) {
          return res.status(404).json({ ok: false, error: "卡密不存在" });
        }

        adminLogger.warn("删除卡密", {
          admin: req.currentUser?.username || "",
          code: maskCardCode(code),
          confirmation: "DELETE_CARD",
        });
        res.json({ ok: true });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.get("/api/card-claim/status", (req, res) => {
    try {
      const status = userStore.getCardClaimStatus();
      const availableTimeCards = userStore.getAvailableTimeCardCount();
      res.json({
        ok: true,
        enabled: status.enabled,
        availableTimeCards,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post(
    "/api/admin/card-claim/status",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "UPDATE_CARD_CLAIM_STATUS")) {
          return;
        }

        const { enabled } = req.body || {};
        if (typeof enabled !== "boolean") {
          return res.status(400).json({ ok: false, error: "enabled 必须为布尔值" });
        }
        const availableTimeCards = userStore.getAvailableTimeCardCount();
        if (enabled && availableTimeCards <= 0) {
          return res.status(400).json({
            ok: false,
            error: "可领取时间卡密库存不足，无法开启卡密领取功能",
            availableTimeCards,
          });
        }

        const status = userStore.setCardClaimStatus(enabled);
        adminLogger.warn("更新卡密领取功能状态", {
          admin: req.currentUser?.username || "",
          enabled: !!status.enabled,
          availableTimeCards,
          confirmation: "UPDATE_CARD_CLAIM_STATUS",
        });
        res.json({
          ok: true,
          enabled: status.enabled,
          availableTimeCards,
        });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post("/api/card-claim/claim", (req, res) => {
    try {
      const ip = getRequestIp(req);
      const rateLimit = userStore.checkPublicRateLimit(ip);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          ok: false,
          error: rateLimit.message,
          errorType: "rate_limit",
          remainingMs: rateLimit.remainingMs,
        });
      }
      const userAgent = req.headers["user-agent"] || "";
      const username = String(req.body?.username ?? "").trim() || null;
      userStore.clearExpiredClaimRecords();
      const claim = userStore.claimCardByUA(userAgent, username, ip);
      if (!claim.ok) {
        const payload = { ok: false, error: claim.error };
        if (claim.remainingMs) payload.remainingMs = claim.remainingMs;
        return res.status(400).json(payload);
      }

      res.json({
        ok: true,
        cardCode: claim.cardCode,
        days: claim.days,
        durationValue: claim.durationValue,
        durationUnit: claim.durationUnit,
        durationMs: claim.durationMs,
        isPermanent: claim.isPermanent === true,
        description: claim.description,
        type: claim.type || "time",
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get(
    "/api/admin/card-claim/records",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        res.json({ ok: true, data: userStore.getCardClaimRecords() });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );
}

module.exports = { registerAdminCardRoutes };
