const { requirePermission } = require("./require-permission");
module.exports = { requireAuditAccess: () => requirePermission("audit.manage") };
