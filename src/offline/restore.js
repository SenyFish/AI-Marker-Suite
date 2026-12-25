// 读取旧版留下的本地备份，只补全缺失的配置。
function restoreConfigIfMissing() {
    try {
        const hasPresets = GM_getValue('ai-grading-presets');
        const hasProviders = GM_getValue('ai-grading-providers-v2');
        // 主配置存在，无需恢复
        if (hasPresets && hasProviders) return;

        const backupStr = GM_getValue('ai-grading-config-backup');
        if (!backupStr) return;

        const backup = JSON.parse(backupStr);
        if (!backup.presets && !backup.providers) return;

        console.log('[更新恢复] 检测到配置丢失，发现备份，正在恢复...');
        // 只补缺失键（#293）：绝不覆写现存配置，避免备份后的新改动被回滚
        if (!hasPresets && backup.presets) GM_setValue('ai-grading-presets', backup.presets);
        if (!hasProviders && backup.providers) GM_setValue('ai-grading-providers-v2', backup.providers);
        if (!GM_getValue('ai-grading-workflows') && backup.workflows) GM_setValue('ai-grading-workflows', backup.workflows);
        if (GM_getValue('ai-grading-save-images') === undefined && backup.saveImages !== undefined) GM_setValue('ai-grading-save-images', backup.saveImages);

        // 设置标志，让 init() 中显示提示
        sessionStorage.setItem('ai-config-restored', backup.version || 'unknown');
        console.log('[更新恢复] 配置恢复成功');
    } catch (e) {
        console.warn('[更新恢复] 恢复失败:', e.message);
    }
}
