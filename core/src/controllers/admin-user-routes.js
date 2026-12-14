function maskCardCode(code) {
  const value = String(code || "");
  if (value.length <= 6) return value ? "****" : "";
  return `${value.slice(0, 4)}****${value.slice(-2)}`;
}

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

function registerAdminUserRoutes({
  app,
  requireAdminToken,
  requireAdminRole,
  requireSuperAdminRole,
  requireDangerConfirmation,
  getAdminUserMutationError,
  userStore,
  adminLogger,
  invalidateAdminSessions,
  updateAdminSessions,
  store = null,
  getProvider = () => null,
}) {
  function getProviderInstance() {
    try {
      return typeof getProvider === "function" ? getProvider() : null;
    } catch {
      return null;
    }
  }

  function getAccountsOfUser(username) {
    const provider = getProviderInstance();
    try {
      if (provider && typeof provider.getAccounts === "function") {
        const data = provider.getAccounts();
        if (Array.isArray(data?.accounts)) {
          return data.accounts.filter(
            (account) => String(account?.username || "admin").trim() === username,
          );
        }
      }
    } catch {}
    try {
      if (store && typeof store.getAccountsByUser === "function") {
        return store.getAccountsByUser(username).accounts || [];
      }
      if (store && typeof store.getAccounts === "function") {
        const data = store.getAccounts();
        return (data?.accounts || []).filter(
          (account) => String(account?.username || "admin").trim() === username,
        );
      }
    } catch {}
    return [];
  }

  function cleanupUserAccounts(username) {
    const accounts = getAccountsOfUser(username);
    const provider = getProviderInstance();
    for (const account of accounts) {
      try {
        if (provider && typeof provider.stopAccount === "function") {
          provider.stopAccount(account.id);
        }
      } catch {}
      try {
        if (provider && typeof provider.onWxAccountDeleted === "function") {
          provider.onWxAccountDeleted(account.id);
        }
      } catch {}
    }
    if (store && typeof store.deleteAccountsByUser === "function") {
      try {
        store.deleteAccountsByUser(username);
      } catch (error) {
        adminLogger.warn("清理用户账号失败", {
          username,
          error: error?.message || String(error),
        });
      }
    }
    return accounts.length;
  }

  function refreshSessionsForUser(username) {
    const fresh = userStore.getUserAuthState(username);
    if (!fresh) {
      invalidateAdminSessions((session) => session.username === username);
      return;
    }
    updateAdminSessions(
      (session) => session.username === username,
      (session) => {
        session.role = fresh.role;
        session.card = fresh.card;
        session.accountLimit = fresh.accountLimit;
        session.mustChangePassword = fresh.mustChangePassword;
      },
    );
  }

  app.get("/api/admin/users", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      res.json({ ok: true, data: userStore.getAllUsers() });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get(
    "/api/admin/users-with-password",
    requireAdminToken,
    requireSuperAdminRole,
    (req, res) => {
      try {
        res.json({ ok: true, data: userStore.getAllUsersWithPassword() });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post(
    "/api/admin/users/clear-expired",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "CLEAR_EXPIRED_USERS")) return;
        const result = userStore.clearExpiredUsers();
        if (result.ok && result.deletedCount > 0) {
          for (const username of result.deletedUsers) {
            cleanupUserAccounts(username);
            invalidateAdminSessions((session) => session.username === username);
          }
          adminLogger.info("清理到期用户", {
            admin: req.currentUser.username,
            deletedCount: result.deletedCount,
            deletedUsers: result.deletedUsers,
          });
        }
        res.json(result);
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post(
    "/api/admin/users/:username",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "UPDATE_USER_STATUS")) return;
        const username = String(req.params.username || "").trim();
        const mutationError = getAdminUserMutationError(req.currentUser, username);
        if (mutationError) {
          return res.status(403).json({ ok: false, error: mutationError });
        }
        const targetRole = userStore.getUserRole(username);
        if (!targetRole) {
          return res.status(404).json({ ok: false, error: "用户不存在" });
        }
        if (targetRole !== "user") {
          return res.status(400).json({ ok: false, error: "管理员账号无需设置状态或有效期" });
        }

        const body = req.body || {};
        const updates = {};
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== "boolean") {
            return res.status(400).json({ ok: false, error: "enabled 必须为布尔值" });
          }
          updates.enabled = body.enabled;
        }
        if (body.expiresAt !== undefined) {
          if (body.expiresAt !== null) {
            const expiresAt = Number(body.expiresAt);
            if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
              return res.status(400).json({ ok: false, error: "无效的到期时间" });
            }
            updates.expiresAt = Math.floor(expiresAt);
          } else {
            updates.expiresAt = null;
          }
        }
        if (Object.keys(updates).length === 0) {
          return res.status(400).json({ ok: false, error: "没有可更新的字段" });
        }

        let user;
        try {
          user = userStore.updateUser(username, updates);
        } catch (error) {
          return res.status(400).json({ ok: false, error: error.message });
        }
        if (!user) {
          return res.status(404).json({ ok: false, error: "用户不存在" });
        }

        if (updates.enabled === false) {
          invalidateAdminSessions((session) => session.username === username);
        } else {
          refreshSessionsForUser(username);
        }

        adminLogger.warn("更新用户状态", {
          admin: req.currentUser?.username || "",
          username,
          enabled: user && user.card ? user.card.enabled !== false : null,
          expiresAt: user && user.card ? user.card.expiresAt || null : null,
          confirmation: "UPDATE_USER_STATUS",
        });
        res.json({ ok: true, data: user });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post(
    "/api/admin/users/:username/edit",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "EDIT_USER")) return;
        const username = String(req.params.username || "").trim();
        const mutationError = getAdminUserMutationError(req.currentUser, username);
        if (mutationError) {
          return res.status(403).json({ ok: false, error: mutationError });
        }

        const {
          newUsername,
          password,
          accountLimit,
          expiresAt,
          isPermanent,
        } = req.body || {};
        const result = userStore.editUser(username, {
          newUsername,
          password,
          accountLimit,
          expiresAt,
          isPermanent,
        });
        if (!result.ok) return res.status(400).json(result);

        const nextUsername = result.user?.username || username;
        if (nextUsername !== username && store && typeof store.renameAccountOwner === "function") {
          try {
            store.renameAccountOwner(username, nextUsername);
          } catch (error) {
            adminLogger.warn("迁移用户账号归属失败", {
              username,
              newUsername: nextUsername,
              error: error?.message || String(error),
            });
          }
        }

        const changedPassword = !!String(password || "").trim();
        if (changedPassword) {
          invalidateAdminSessions(
            (session) => session.username === username || session.username === nextUsername,
          );
        } else {
          updateAdminSessions(
            (session) => session.username === username || session.username === nextUsername,
            (session) => {
              session.username = nextUsername;
              session.role = result.user.role;
              session.card = result.user.card;
              session.accountLimit = result.user.accountLimit;
              session.mustChangePassword = result.user.mustChangePassword === true;
            },
          );
        }

        adminLogger.warn("编辑用户资料", {
          admin: req.currentUser?.username || "",
          username,
          newUsername: nextUsername,
          changedPassword,
          accountLimit: result.user?.accountLimit || null,
          isPermanent: isPermanent === true,
          expiresAt: expiresAt ?? null,
          confirmation: "EDIT_USER",
        });
        res.json({ ok: true, data: result.user });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.delete(
    "/api/admin/users/:username",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "DELETE_USER")) return;
        const username = String(req.params.username || "").trim();
        const currentUser = req.currentUser;
        if (currentUser && currentUser.username === username) {
          return res
            .status(400)
            .json({ ok: false, error: "不能删除自己的账号" });
        }

        const mutationError = getAdminUserMutationError(currentUser, username);
        if (mutationError) {
          return res.status(403).json({ ok: false, error: mutationError });
        }

        const result = userStore.deleteUser(username, true);
        if (!result.ok) return res.status(400).json(result);

        const deletedAccounts = cleanupUserAccounts(username);
        invalidateAdminSessions((session) => session.username === username);
        adminLogger.warn("删除用户", {
          admin: req.currentUser?.username || "",
          username,
          deletedAccounts,
          confirmation: "DELETE_USER",
        });
        res.json({ ok: true, deletedAccounts });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );

  app.post(
    "/api/admin/users/:username/renew",
    requireAdminToken,
    requireAdminRole,
    (req, res) => {
      try {
        if (!requireDangerConfirmation(req, res, "RENEW_USER")) return;
        const username = String(req.params.username || "").trim();
        const mutationError = getAdminUserMutationError(req.currentUser, username);
        if (mutationError) {
          return res.status(403).json({ ok: false, error: mutationError });
        }
        const cardCode = userStore.normalizeCardCode(req.body?.cardCode);
        if (!cardCode) {
          return res.status(400).json({ ok: false, error: "请提供卡密" });
        }

        const result = userStore.renewUser(username, cardCode);
        if (!result.ok) return res.status(400).json(result);

        refreshSessionsForUser(username);
        userStore.addLoginLog(
          "renew",
          username,
          null,
          getRequestIp(req),
          req.headers["user-agent"] || "",
        );
        const data = {
          card: result.card,
          accountLimit: result.accountLimit,
          cardType: result.cardType,
        };
        adminLogger.warn("用户续费", {
          admin: req.currentUser?.username || "",
          username,
          cardCode: maskCardCode(cardCode),
          cardType: result.cardType || null,
          accountLimit: result.accountLimit ?? null,
          confirmation: "RENEW_USER",
        });
        res.json({ ok: true, data });
      } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
      }
    },
  );
}

module.exports = { registerAdminUserRoutes };
