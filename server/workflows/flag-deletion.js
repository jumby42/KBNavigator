const { afterCommit } = require("../persistence/sqlite-operations");
const { hasPermission, canAccessFlag } = require("../services/permissions");

const unavailable = () => ({ ok: false, statusCode: 403, message: "Flag deletion is unavailable for this flag." });

function createFlagDeletion({ flagService, userService, journal, affectedContentPolicy, refresh, auditService }) {
  async function inspect(actor, id) {
    if (typeof affectedContentPolicy?.inspect !== "function" ||
        typeof affectedContentPolicy.stageRemoval !== "function") return unavailable();
    const principal = await userService.getPrincipal(actor);
    if (!hasPermission(principal, "flags.manage")) return unavailable();
    const definition = (await flagService.listDefinitions()).find((flag) => flag.id === id);
    if (!definition) return unavailable();
    const impact = await affectedContentPolicy.inspect({ principal, flagId: id });
    if (impact?.complete !== true || typeof impact.version !== "string" || !impact.version ||
        !Array.isArray(impact.targets) || (impact.targets.length && !canAccessFlag(principal, id)) ||
        impact.targets.some((target) =>
          target.authorized !== true || typeof target.private !== "boolean" ||
          !["live", "retained"].includes(target.state))) return unavailable();

    const version = journal.sign("flag-deletion", principal.authorizationVersion, actor, definition, impact.version);
    const counts = { live: 0, retained: 0 };
    for (const target of impact.targets) {
      if (!target.private) counts[target.state]++;
    }
    return { ok: true, impact, version, counts };
  }

  return {
    async preview(actor, id) {
      const plan = await inspect(actor, id);
      if (!plan.ok) return plan;
      return { ok: true, version: plan.version, counts: plan.counts,
        warning: "Removing this flag may allow more accounts to access affected content." };
    },

    delete(actor, id, version, operationId) {
      return journal.run({
        id: operationId, actor, action: "flag-delete", parameters: [id, version], authorization: true,
        authorizeReplay: async () => {
          const principal = await userService.getPrincipal(actor);
          if (!affectedContentPolicy || !hasPermission(principal, "flags.manage")) return false;
          return principal.automaticFlagAccess || (await affectedContentPolicy.authorizeReplay?.({
            principal, flagId: id, version
          })) === true;
        }
      }, async () => {
        const plan = await inspect(actor, id);
        if (!plan.ok) return plan;
        if (typeof version !== "string" || version !== plan.version)
          return { ok: false, statusCode: 409, message: "Flag impact changed. Review the current plan." };
        // The policy supplies complete, versioned reference changes through #11.
        if (await affectedContentPolicy.stageRemoval(plan.impact, id) !== true) return unavailable();
        await userService.removeFlagReferences(id);
        await flagService.removeDefinition(id);
        auditService.stageFlagDeletion({ actor, flagId: id, counts: plan.counts });
        await afterCommit(() => refresh?.());
        return { ok: true };
      });
    }
  };
}

module.exports = { createFlagDeletion };
