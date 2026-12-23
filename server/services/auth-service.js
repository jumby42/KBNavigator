class AuthService {
  constructor(config, logger, userService) {
    this.config = config;
    this.logger = logger;
    this.userService = userService;
  }

  async login({ username, password, ip }) {
    const user = await this.userService.verifyCredentials(username, password);
    if (!user) {
      this.logger.warn("Login failed", {
        event: "login_failed",
        ip: ip || "unknown"
      });
      return { ok: false, message: "Invalid credentials" };
    }

    await this.userService.updateLastLogin(user.id);
    this.logger.info("Login success", {
      event: "login_success",
      actor: user.id,
      username: user.username,
      role: user.role,
      ip: ip || "unknown"
    });

    return {
      ok: true,
      sessionKey: user.sessionKey,
      user: Object.fromEntries(Object.entries(user).filter(([key]) => key !== "sessionKey"))
    };
  }
}

module.exports = {
  AuthService
};
