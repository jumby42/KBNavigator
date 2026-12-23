const prefix = "kbn.editor-recovery.";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function openEditorRecovery({ bucket, key }, storage) {
  const material = Uint8Array.from(key.match(/../g), (byte) => Number.parseInt(byte, 16));
  const secret = await crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
  const namespace = prefix + bucket + ".";
  const associatedData = encoder.encode(namespace);
  let slot = namespace + crypto.randomUUID();
  let written = null;
  let generation = 0;

  async function latest() {
    const names = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    let newest;
    for (const name of names) {
      if (!name?.startsWith(namespace)) continue;
      const encoded = storage.getItem(name);
      if (!encoded) continue;
      try {
        const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
        const decoded = await crypto.subtle.decrypt({
          name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: associatedData
        }, secret, bytes.subarray(12));
        const value = JSON.parse(decoder.decode(decoded));
        if (typeof value.content === "string" && Number.isFinite(value.savedAt) &&
            (!newest || newest.value.savedAt < value.savedAt)) {
          newest = { name, encoded, value };
        }
      } catch {
        // A corrupt copy cannot prevent opening an independent usable copy.
      }
    }
    return newest;
  }

  return {
    latest,
    resume(record) {
      slot = record.name;
      written = record.encoded;
    },
    async save(snapshot) {
      const current = ++generation;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({
        name: "AES-GCM", iv, additionalData: associatedData
      }, secret, encoder.encode(JSON.stringify({ ...snapshot, savedAt: Date.now() }))));
      if (current !== generation) return false;
      if (storage.getItem(slot) !== written) slot = namespace + crypto.randomUUID();
      const bytes = new Uint8Array(iv.length + ciphertext.length);
      bytes.set(iv);
      bytes.set(ciphertext, iv.length);
      const encoded = encodeBase64(bytes);
      storage.setItem(slot, encoded);
      written = encoded;
      return true;
    },
    clear() {
      ++generation;
      if (written && storage.getItem(slot) === written) storage.removeItem(slot);
      written = null;
    },
    cancel() {
      ++generation;
    }
  };
}
