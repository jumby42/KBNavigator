const http = require("node:http");
const { loadConfig } = require("./services/config-service");

process.exitCode = 1;
const { port } = loadConfig();
const request = http.get({ host: "127.0.0.1", port, path: "/api/ready", timeout: 4000 }, (response) => {
  response.resume();
  response.on("end", () => {
    if (response.statusCode === 200) process.exitCode = 0;
  });
});
request.on("timeout", () => request.destroy());
request.on("error", () => {});
