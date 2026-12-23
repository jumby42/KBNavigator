function createContentRefresh(kbService, kbAdminService, source) {
  return {
    async syncSearchIndex(mutation) {
      if (!kbService) return;
      try {
        await mutation();
      } catch {
        kbService.markSearchIndexDirty?.(source + "-mutation-sync-failed");
      }
    },
    markTreeCacheDirty(reason) {
      kbAdminService?.markTreeCacheDirty?.(reason);
    },
    markReadCacheDirty(reason) {
      kbService?.markReadCacheDirty?.(reason);
    }
  };
}

module.exports = { createContentRefresh };
