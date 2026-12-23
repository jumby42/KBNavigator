function assetPrefix(relative) {
  return "/api/asset/" + relative.split("/").map(encodeURIComponent).join("/") + "/";
}

function rebaseAssets(source, original, destination) {
  const prefixes = [...new Set([assetPrefix(original), "/api/asset/" + original + "/"])]
    .map((prefix) => prefix.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"));
  // Rewrite image definitions and inline image destinations in a single pass.
  const destinationPrefix = new RegExp("(^ {0,3}\\[[^\\]\\r\\n]+\\]:[ \\t]*<?|!\\[[^\\r\\n]*?\\]\\([ \\t]*<?)(?:" +
    prefixes.join("|") + ")", "gm");
  return source.replace(destinationPrefix, (_match, lead) => lead + assetPrefix(destination));
}

const stableAttachmentName = /^image-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:png|jpe?g|gif|webp)$/;

function ownedAssetName(relative, articlePath) {
  if (stableAttachmentName.test(relative)) return relative;
  const prefix = articlePath + "/";
  if (!relative.startsWith(prefix)) return null;
  const name = relative.slice(prefix.length);
  return name && !/[\\/]/.test(name) ? name : null;
}

function retainedAssetUrl(endpoint, source) {
  return endpoint + (endpoint.includes("?") ? "&" : "?") + "source=" + encodeURIComponent(source.slice("/api/asset/".length).split(/[?#]/, 1)[0]);
}

module.exports = { assetPrefix, rebaseAssets, stableAttachmentName, ownedAssetName, retainedAssetUrl };
