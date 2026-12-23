const { afterCommit } = require("../persistence/sqlite-operations");

function createAccountOperations({ userService, sessionService, lockService, journal }) {
  function run(action, actor, parameters, id, task, receipt) {
    return journal.run({ id, actor, action, parameters, authorization: true,
      captureReplayAuthority: async () => (await userService.getPrincipal(actor))?.authorizationVersion,
      authorizeReplay: (authority) => userService.canReplay(actor, action, parameters, authority) }, task, receipt);
  }

  async function finishAccountChange(id, result) {
    if (result.ok) {
      await afterCommit(async () => {
        await sessionService.invalidateUserSessions(id);
        await lockService.releaseLocksByOwner(id);
      });
    }
    return result;
  }

  return {
    updateAccount(id, changes, actor, operationId) {
      return run("account-update", actor, [id, changes], operationId,
        async () => finishAccountChange(id, await userService.updateAccount(id, changes, actor)));
    },
    resetPassword(id, actor, operationId) {
      return run("account-reset", actor, [id], operationId,
        async () => finishAccountChange(id, await userService.resetPassword(id, actor)),
        () => ({ ok: true, credentialReissueRequired: true,
          message: "Password reset completed. Use an authorized reset to issue a new temporary password." }));
    },
    async deleteAccount(id, confirm, actor, operationId) {
      if (confirm !== true) return { ok: false, message: "Deletion requires explicit confirmation." };
      return run("account-delete", actor, [id, confirm], operationId,
        async () => finishAccountChange(id, await userService.deleteUser(id, actor)));
    },
    saveRole(changes, actor, operationId) {
      return run("role-save", actor, [changes], operationId, async () => {
        const result = await userService.saveRole(changes, actor);
        if (result.ok) {
          await afterCommit(async () => {
            for (const user of await userService.listUsers()) {
              if (user.role === changes.id && !user.isOwner) await sessionService.invalidateUserSessions(user.id);
            }
          });
        }
        return result;
      });
    },
    deleteRole(changes, actor, operationId) {
      return run("role-delete", actor, [changes], operationId, async () => {
        const result = await userService.deleteRole(actor, changes);
        if (!result.ok) return result;
        for (const id of result.affectedIds) await finishAccountChange(id, result);
        return { ok: true, reassigned: result.reassigned };
      }, (result) => result);
    },
    async changePassword(id, oldPassword, newPassword, operationId) {
      if (!oldPassword || !newPassword) {
        return { ok: false, message: "Current and new password are required." };
      }
      return run("account-change-password", id, [oldPassword, newPassword], operationId, async () => {
        const result = await userService.changePassword(id, oldPassword, newPassword);
        if (result.ok) await afterCommit(() => sessionService.invalidateUserSessions(id));
        return result;
      });
    }
  };
}

module.exports = { createAccountOperations };
