const path = require("node:path");

const assetPaths = [
  "bootstrap/dist/css/bootstrap.min.css",
  "bootstrap/dist/css/bootstrap.min.css.map",
  "bootstrap/dist/js/bootstrap.bundle.min.js",
  "bootstrap/dist/js/bootstrap.bundle.min.js.map",
  "bootstrap-icons/font/bootstrap-icons.min.css",
  "bootstrap-icons/font/fonts/bootstrap-icons.woff",
  "bootstrap-icons/font/fonts/bootstrap-icons.woff2"
];

function browserAssets(projectRoot) {
  return assetPaths.map((file) => ({
    url: "/public/vendor/" + file,
    file: path.join(projectRoot, "node_modules", file)
  }));
}

function documentAssetUrls(html) {
  return [...html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
}

module.exports = { browserAssets, documentAssetUrls };
