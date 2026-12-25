// 本地供应商、工作流与旧版配置迁移。所有模型选择均来自本机存储。
function isLegacyAccountName(name) {
    return /^(?:5plus1(?:官方|API)?|fiveplusone)$/i.test(name);
}

// 有些用户沿用过旧内置名称，但已改用自己的兼容接口。
function isCustomModelEndpoint(endpoint) {
    if (!endpoint) return false;
    try { validateModelEndpoint(endpoint); return true; }
    catch { return false; }
}

function builtinWorkflowType(workflow) {
    if (!workflow?.isBuiltin) return null;
    if (workflow.dualEval?.enabled) return workflow.id === 'dual' ? 'dual' : null;
    return workflow.id === 'fast' || workflow.id === 'normal' ? 'single' : null;
}

function getGradingModelChoice(workflow, preferences, mode, role) {
    const original = role === 'primary' ? workflow?.model : workflow?.dualEval?.[role];
    if (!original?.provider) return null;
    const provider = ProviderManager.getProvider(original.provider);
    const models = Object.entries(provider?.models || {}).map(([id, info]) => ({
        id, name: info?.label || id, tags: info?.tags || []
    }));
    const byWorkflow = preferences?.byWorkflow || {};
    const saved = Object.hasOwn(byWorkflow, workflow.id) ? byWorkflow[workflow.id] :
        (preferences?.workflowId === workflow.id ? preferences : null);
    const selected = !original.explicit && saved?.[role]?.provider === original.provider && saved[role].model;
    const model = selected && selected !== original.model
        ? { ...original, model: selected, reasoningEffort: '' } : original;
    return { original, model, models };
}

function isProviderDataValid(data) {
    const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
    return record(data?.providers) && Object.values(data.providers).every(provider => record(provider) &&
        (provider.models === undefined || record(provider.models)));
}

function isWorkflowDataValid(data) {
    const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
    return record(data?.workflows) && Object.values(data.workflows).every(record);
}

// ========== 供应商管理器 ==========
const ProviderManager = {
    data: null,
    init() {
        this._writeDisabled = false;
        this._storageBaseline = null;
        if (typeof configurationImportRecoveryBlocked !== 'undefined' && configurationImportRecoveryBlocked) { this._enterReadOnly(null); return; }
        let raw = null;
        try {
            raw = GM_getValue('ai-grading-providers-v2');
        } catch (e) {
            console.error('❌ ProviderManager init 读取失败，进入只读降级:', e);
            this._enterReadOnly(null);
            return;
        }
        if (raw) {
            try {
                this.data = JSON.parse(raw);
                if (!isProviderDataValid(this.data)) throw new Error('供应商数据格式不正确');
                this._storageBaseline = JSON.parse(raw);
            } catch (e) {
                // 解析失败：救原始字节 + 只读降级，绝不覆写清空（#293）
                this._enterReadOnly(raw, e);
                return;
            }
            // 迁移隔离（#293）：失败保留已加载数据
            try {
                this._migrateProviders();
            } catch (e) {
                console.error('[providers] 迁移失败（保留原数据继续）:', e);
            }
        } else {
            // 尝试迁移旧格式
            try {
                const oldSaved = GM_getValue('ai-grading-providers');
                this.data = oldSaved ? this._migrateFromV1(JSON.parse(oldSaved)) : this._getDefault();
                this._migrateProviders();
            } catch (e) {
                this._enterReadOnly(null, e);
                return;
            }
            saveInitialConfiguration(this, '供应商');
        }
    },
    // 只读降级（#293）：禁止保存覆写；原始字节存 rescue 键供恢复
    _enterReadOnly(raw, err) {
        if (err) console.error('❌ ProviderManager 数据解析失败，进入只读降级:', err);
        try { if (raw != null) GM_setValue('ai-grading-providers-v2-rescue', String(raw)); } catch (_) {}
        this.data = this._getDefault();
        this._degradedBase = JSON.parse(JSON.stringify(this.data));
        this._writeDisabled = true;
    },
    _migrateProviders() {
        let changed = false;
        const defaults = this._getDefault();

        // 旧账号凭据绝不复制到新供应商。名称相同的自定义接口只改显示名称。
        for (const [name, entry] of Object.entries(this.data.providers)) {
            if (!isLegacyAccountName(name)) continue;
            if (isCustomModelEndpoint(entry.endpoint)) {
                let alias = '旧版自定义接口';
                for (let i = 2; Object.hasOwn(this.data.providers, alias); i++) alias = '旧版自定义接口 ' + i;
                this.data.providers[alias] = {
                    endpoint: entry.endpoint, apiKey: entry.apiKey || '', models: entry.models || {}, migratedFrom: name
                };
                if (this.data.activeProvider === name) this.data.activeProvider = alias;
            }
            delete this.data.providers[name];
            changed = true;
        }
        if (Object.keys(this.data.providers).length === 0) {
            this.data.providers = JSON.parse(JSON.stringify(defaults.providers));
            this.data._seededDeepSeekKimiV1 = true;
            changed = true;
        }
        // 自动修正已有供应商未填写 /chat/completions 路径的根域名 URL（防止 HTTP 404）
        for (const p of Object.values(this.data.providers)) {
            if (p && typeof p.endpoint === 'string' && p.endpoint.trim()) {
                const normalized = normalizeChatCompletionsEndpoint(p.endpoint);
                if (normalized !== p.endpoint) {
                    p.endpoint = normalized;
                    changed = true;
                }
            }
        }
        // 旧配置只补齐缺失的预设，已有自定义端点和密钥保持原样。
        if (!this.data._seededDeepSeekKimiV1) {
            for (const name of ['DeepSeek', 'Kimi']) {
                if (!Object.hasOwn(this.data.providers, name)) this.data.providers[name] = defaults.providers[name];
            }
            // 将 DeepSeek、Kimi 排在供应商下拉列表最前面
            const ordered = Object.create(null);
            for (const k of ['DeepSeek', 'Kimi', ...Object.keys(this.data.providers)]) {
                if (this.data.providers[k] && !Object.prototype.hasOwnProperty.call(ordered, k)) {
                    ordered[k] = this.data.providers[k];
                }
            }
            this.data.providers = ordered;
            this.data._seededDeepSeekKimiV1 = true;
            changed = true;
        }
        if (!this.data.providers[this.data.activeProvider]) {
            this.data.activeProvider = Object.keys(this.data.providers)[0];
            const firstModels = Object.keys(this.data.providers[this.data.activeProvider]?.models || {});
            this.data.activeModel = firstModels[0] || '';
            changed = true;
        }

        if (changed) {
            saveInitialConfiguration(this, '供应商');
        }
    },
    _getDefault() {
        return {
            providers: {
                'DeepSeek': {
                    endpoint: 'https://api.deepseek.com/chat/completions',
                    apiKey: '',
                    models: {
                        'deepseek-flash': { label: 'DeepSeek Flash', tags: ['视觉', '推荐'] }
                    }
                },
                'Kimi': {
                    endpoint: 'https://api.moonshot.cn/v1/chat/completions',
                    apiKey: '',
                    models: {
                        'kimi-k3': { label: 'Kimi K3', tags: ['视觉', '轻量'] },
                        'kimi-k3.1-pro': { label: 'Kimi K3.1 Pro', tags: ['视觉', '专业'] },
                        'kimi-k2.5': { label: 'Kimi K2.5', tags: ['视觉'] }
                    }
                },
                'OpenAI兼容': {
                    endpoint: 'https://api.openai.com/v1/chat/completions',
                    apiKey: '',
                    models: {
                        'gpt-4o-mini': { label: 'GPT-4o Mini', tags: ['轻量'] },
                        'gpt-4o': { label: 'GPT-4o', tags: ['专业'] }
                    }
                }
            },
            activeProvider: 'DeepSeek',
            activeModel: 'deepseek-flash',
            _seededDeepSeekKimiV1: true
        };
    },
    _migrateFromV1(oldData) {
        const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
        if (!record(oldData?.list) || Object.values(oldData.list).some(value => !record(value))) throw new Error('旧供应商数据格式不正确');
        const newData = this._getDefault();
        if (Object.hasOwn(oldData.list, '火山引擎')) {
            newData.providers['火山引擎'] = {
                endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
                apiKey: '',
                models: {
                    'doubao-seed-2-0-lite-260428': { label: '豆包 Seed Lite', tags: ['轻量'] },
                    'doubao-seed-2-0-pro-260215': { label: '豆包 Seed Pro', tags: ['专业'] },
                },
            };
        }
        if (oldData.list) {
            for (const [name, config] of Object.entries(oldData.list)) {
                if (isLegacyAccountName(name) && !isCustomModelEndpoint(config.endpoint)) continue;
                if (['__proto__', 'constructor', 'prototype'].includes(name)) throw Error('无效的旧版供应商名称');
                if (!Object.hasOwn(newData.providers, name)) {
                    newData.providers[name] = {
                        endpoint: config.endpoint || '',
                        apiKey: config.apiKey || '',
                        models: {}
                    };
                }
                newData.providers[name].endpoint = config.endpoint || newData.providers[name].endpoint;
                newData.providers[name].apiKey = config.apiKey || '';
                if (config.model) {
                    newData.providers[name].models[config.model] = { label: config.model, tags: [] };
                }
            }
        }
        if (oldData.active && newData.providers[oldData.active]) {
            newData.activeProvider = oldData.active;
            const provider = newData.providers[oldData.active];
            const modelKeys = Object.keys(provider.models);
            newData.activeModel = oldData.list?.[oldData.active]?.model || modelKeys[0] || '';
        }
        console.log('[ProviderManager] 已从 v1 格式迁移');
        return newData;
    },
    save() {
        if (typeof configurationImportRecoveryBlocked !== 'undefined' && configurationImportRecoveryBlocked) return false;
        if (this._writeDisabled) {
            // 惰性探活：读取恢复后合并原数据与保护期编辑（与 preset 对齐）。
            try {
                const probe = GM_getValue('ai-grading-providers-v2');
                const recovered = probe ? JSON.parse(probe) : null;
                if (isProviderDataValid(recovered)) {
                    this._storageBaseline = JSON.parse(probe);
                    this.data = mergeRecoveredData(recovered, this.data, this._degradedBase);
                    this._writeDisabled = false;
                    if (typeof showToast === 'function') showToast('供应商配置存储已恢复，请再次点击保存');
                    return false;
                }
            } catch (_) { /* 维持降级 */ }
            console.error('[providers] 存储处于只读降级，跳过保存以保护原数据（#293）');
            if (typeof showToast === 'function') showToast('⚠️ 供应商配置存储异常：本次修改未保存（原数据已保护）');
            return false;
        }
        return saveConfigurationEdits(this, 'ai-grading-providers-v2', '供应商', isProviderDataValid, ['activeProvider', 'activeModel']);
    },
    getProvider(name) {
        return Object.prototype.hasOwnProperty.call(this.data.providers, name) ? this.data.providers[name] : null;
    },
    getCurrentProvider() {
        return this.data.providers[this.data.activeProvider] || {};
    },
    getCurrentModel() {
        const provider = this.getCurrentProvider();
        return provider.models?.[this.data.activeModel] || {};
    },
    getCurrentEndpoint() {
        return this.getCurrentProvider().endpoint || '';
    },
    getCurrentApiKey() {
        return this.getCurrentProvider().apiKey || '';
    },
    getCredentialConfig(providerName) {
        return { apiKey: this.getProvider(providerName)?.apiKey || '' };
    },
    hasApiKey(providerName) {
        const credentials = this.getCredentialConfig(providerName);
        return Boolean(credentials.apiKey);
    },
    hasAnyConfiguredProvider() {
        return Object.values(this.data?.providers || {}).some(p => Boolean(p?.apiKey?.trim() && isCustomModelEndpoint(p.endpoint)));
    },
    getCurrentModelId() {
        return this.data.activeModel || '';
    },
    // 获取完整调用配置
    getCallConfig(providerName, modelId) {
        const provider = this.getProvider(providerName);
        if (!provider || !modelId) return null;
        if (!Object.hasOwn(provider.models || {}, modelId)) return null;
        return {
            provider: providerName,
            endpoint: provider.endpoint,
            ...this.getCredentialConfig(providerName),
            model: modelId
        };
    },
    // 添加供应商
    addProvider(name, config) {
        this.data.providers[name] = {
            endpoint: config.endpoint || '',
            apiKey: config.apiKey || '',
            models: config.models || {}
        };
        return this.save();
    },
    // 删除供应商
    deleteProvider(name) {
        const provider = this.data.providers[name];
        if (!provider) return false;
        if (provider.isBuiltin) {
            console.warn('⚠️ 不能删除内置供应商');
            return false;
        }
        if (Object.keys(this.data.providers).length <= 1) return false;
        delete this.data.providers[name];
        if (this.data.activeProvider === name) {
            this.data.activeProvider = Object.keys(this.data.providers)[0];
            const provider = this.getCurrentProvider();
            const modelKeys = Object.keys(provider.models || {});
            this.data.activeModel = modelKeys[0] || '';
        }
        return this.save();
    },
    // 添加模型
    addModel(providerName, modelId, label, tags) {
        const provider = this.data.providers[providerName];
        if (!provider) return false;
        provider.models[modelId] = { label: label || modelId, tags: tags || [] };
        return this.save();
    },
    // 删除模型
    deleteModel(providerName, modelId) {
        const provider = this.data.providers[providerName];
        if (!provider || !provider.models[modelId]) return false;
        // 内置模型不允许删除
        if (provider.models[modelId].isBuiltin) {
            console.warn('⚠️ 不能删除内置模型');
            return false;
        }
        if (Object.keys(provider.models).length <= 1) return false;
        delete provider.models[modelId];
        if (this.data.activeProvider === providerName && this.data.activeModel === modelId) {
            this.data.activeModel = Object.keys(provider.models)[0] || '';
        }
        return this.save();
    },
    // 设置当前活跃
    setActive(providerName, modelId) {
        if (this.data.providers[providerName]) {
            this.data.activeProvider = providerName;
            if (modelId && this.data.providers[providerName].models[modelId]) {
                this.data.activeModel = modelId;
            }
            return this.save();
        }
    }
};
ProviderManager.init();

// ========== 工作流管理器 ==========
const WorkflowManager = {
    data: null,
    init() {
        this._writeDisabled = false;
        this._storageBaseline = null;
        if (typeof configurationImportRecoveryBlocked !== 'undefined' && configurationImportRecoveryBlocked) { this._enterReadOnly(null); return; }
        let raw = null;
        try {
            raw = GM_getValue('ai-grading-workflows');
        } catch (e) {
            console.error('❌ WorkflowManager init 读取失败，进入只读降级:', e);
            this._enterReadOnly(null);
            return;
        }
        if (raw) {
            try {
                this.data = JSON.parse(raw);
                if (!isWorkflowDataValid(this.data)) throw new Error('工作流数据格式不正确');
                this._storageBaseline = JSON.parse(raw);
            } catch (e) {
                this._enterReadOnly(raw, e);
                return;
            }
            try {
                this._migrateWorkflows();
            } catch (e) {
                console.error('[workflows] 迁移失败（保留原数据继续）:', e);
            }
        } else {
            this.data = this._getDefault();
            saveInitialConfiguration(this, '工作流');
        }
    },
    // 只读降级（#293）：禁止保存覆写；原始字节存 rescue 键供恢复
    _enterReadOnly(raw, err) {
        if (err) console.error('❌ WorkflowManager 数据解析失败，进入只读降级:', err);
        try { if (raw != null) GM_setValue('ai-grading-workflows-rescue', String(raw)); } catch (_) {}
        this.data = this._getDefault();
        this._degradedBase = JSON.parse(JSON.stringify(this.data));
        this._writeDisabled = true;
    },
    _migrateWorkflows(providerMap = ProviderManager.data.providers) {
        let changed = false;
        const defaults = this._getDefault();
        const currentVersion = SCRIPT_CONFIG.VERSION;
        const lastMigratedVersion = this.data._migratedVersion || '';

        // 仅在版本升级时补全内置工作流，不覆盖用户选择
        const shouldMigrateDefaults = lastMigratedVersion !== currentVersion;

        for (const [name, wf] of Object.entries(defaults.workflows)) {
            if (!this.data.workflows[name]) { this.data.workflows[name] = wf; changed = true; }
        }
        for (const [name, wf] of Object.entries(this.data.workflows)) {
            const initial = defaults.workflows[name];
            const roles = [initial?.model, initial?.dualEval?.secondary, initial?.dualEval?.arbitration];
            for (const [idx, model] of [wf.model, wf.dualEval?.secondary, wf.dualEval?.arbitration].entries()) {
                if (!model || !isLegacyAccountName(model.provider)) continue;
                const imported = Object.entries(providerMap).find(([, p]) =>
                    p.migratedFrom === model.provider && Object.hasOwn(p.models || {}, model.model));
                if (imported) {
                    model.provider = imported[0];
                } else {
                    // 内置主评、副评、仲裁分别恢复本地默认值，避免误选其他自定义服务商。
                    const selection = roles[idx] || { provider: 'DeepSeek', model: 'deepseek-flash' };
                    Object.assign(model, selection, { reasoningEffort: '' });
                }
                changed = true;
            }
            if (wf.isBuiltin && defaults.workflows[name]) {
                const defaultWf = defaults.workflows[name];
                // 迁移 reasoningEffort 字段（始终执行，因为旧数据可能缺少此字段）
                if (wf.model && defaultWf.model && wf.model.reasoningEffort === undefined) {
                    wf.model.reasoningEffort = defaultWf.model.reasoningEffort || '';
                    changed = true;
                }
                // 仅在版本升级时补充缺失字段，不覆盖用户已修改的配置
                if (shouldMigrateDefaults) {
                    // 模型配置：仅补充缺失字段，不整体替换（用户可自定义 provider/model）
                    if (wf.model && defaultWf.model) {
                        for (const k of Object.keys(defaultWf.model)) {
                            if (wf.model[k] === undefined) {
                                wf.model[k] = defaultWf.model[k];
                                changed = true;
                            }
                        }
                    }
                    // 双评配置：仅补充新增字段，不覆盖用户已修改的值（如 threshold）
                    if (defaultWf.dualEval && wf.dualEval) {
                        for (const key of Object.keys(defaultWf.dualEval)) {
                            if (wf.dualEval[key] === undefined) {
                                wf.dualEval[key] = defaultWf.dualEval[key];
                                changed = true;
                            }
                        }
                        // secondary/arbitration 子对象：只填缺失字段，不整体替换
                        for (const subKey of ['secondary', 'arbitration']) {
                            if (defaultWf.dualEval[subKey] && wf.dualEval[subKey]) {
                                for (const k of Object.keys(defaultWf.dualEval[subKey])) {
                                    if (wf.dualEval[subKey][k] === undefined) {
                                        wf.dualEval[subKey][k] = defaultWf.dualEval[subKey][k];
                                        changed = true;
                                    }
                                }
                            } else if (defaultWf.dualEval[subKey] && !wf.dualEval[subKey]) {
                                wf.dualEval[subKey] = defaultWf.dualEval[subKey];
                                changed = true;
                            }
                        }
                    } else if (defaultWf.dualEval && !wf.dualEval) {
                        wf.dualEval = defaultWf.dualEval;
                        changed = true;
                    }
                }
            }
        }
        if (changed || shouldMigrateDefaults) {
            this.data._migratedVersion = currentVersion;
            console.log('[WorkflowManager] 已迁移内置工作流配置');
            saveInitialConfiguration(this, '工作流');
        }
    },
    _getDefault() {
        return {
            workflows: {
                '快速批改(推荐)': {
                    id: 'fast',
                    description: '单个模型快速评分，适合大多数日常题型',
                    model: { provider: 'DeepSeek', model: 'deepseek-flash', reasoningEffort: '' },
                    dualEval: null,
                    isBuiltin: true
                },
                '普通批改': {
                    id: 'normal',
                    description: '使用高精度单模型评分',
                    model: { provider: 'Kimi', model: 'kimi-k3.1-pro', reasoningEffort: '' },
                    dualEval: null,
                    isBuiltin: true
                },
                '双评模式(高精度)': {
                    id: 'dual',
                    description: '双模型独立评分（DeepSeek + Kimi），分差超阈值自动仲裁',
                    model: { provider: 'DeepSeek', model: 'deepseek-flash', reasoningEffort: '' },
                    dualEval: {
                        enabled: true,
                        secondary: { provider: 'Kimi', model: 'kimi-k3', reasoningEffort: '' },
                        arbitration: { provider: 'Kimi', model: 'kimi-k3.1-pro', reasoningEffort: '' },
                        threshold: 2,
                        mergeMode: 'round'
                    },
                    isBuiltin: true
                }
            },
            activeWorkflow: 'fast'
        };
    },
    save() {
        if (typeof configurationImportRecoveryBlocked !== 'undefined' && configurationImportRecoveryBlocked) return false;
        if (this._writeDisabled) {
            // 惰性探活：读取恢复后合并原数据与保护期编辑（与 preset 对齐）。
            try {
                const probe = GM_getValue('ai-grading-workflows');
                const recovered = probe ? JSON.parse(probe) : null;
                if (isWorkflowDataValid(recovered)) {
                    this._storageBaseline = JSON.parse(probe);
                    this.data = mergeRecoveredData(recovered, this.data, this._degradedBase);
                    this._writeDisabled = false;
                    if (typeof showToast === 'function') showToast('工作流配置存储已恢复，请再次点击保存');
                    return false;
                }
            } catch (_) { /* 维持降级 */ }
            console.error('[workflows] 存储处于只读降级，跳过保存以保护原数据（#293）');
            if (typeof showToast === 'function') showToast('⚠️ 工作流配置存储异常：本次修改未保存（原数据已保护）');
            return false;
        }
        return saveConfigurationEdits(this, 'ai-grading-workflows', '工作流', isWorkflowDataValid, ['activeWorkflow']);
    },
    getWorkflow(id) {
        // 按 id 查找
        for (const [name, wf] of Object.entries(this.data.workflows)) {
            if (wf.id === id) return { ...wf, name };
        }
        // 按名称查找（兼容）
        if (this.data.workflows[id]) {
            return { ...this.data.workflows[id], name: id };
        }
        return null;
    },
    getActiveWorkflow() {
        return this.getWorkflow(this.data.activeWorkflow) || this.getWorkflow('fast');
    },
    getWorkflowModelConfig(workflowId, wf = this.getWorkflow(workflowId)) {
        if (!wf || !wf.model) return null;
        const callConfig = ProviderManager.getCallConfig(wf.model.provider, wf.model.model);
        if (callConfig && wf.model.reasoningEffort) {
            callConfig.reasoningEffort = wf.model.reasoningEffort;
        }
        if (callConfig) {
            callConfig.outputLimitEnabled = wf.outputLimitEnabled !== false;
            callConfig.maxOutputTokens = wf.maxOutputTokens || 2048;
        }
        return callConfig;
    },
    setActive(id) {
        this.data.activeWorkflow = id;
        return this.save();
    },
    addWorkflow(name, config) {
        this.data.workflows[name] = {
            id: config.id || name.toLowerCase().replace(/\s+/g, '-'),
            description: config.description || '',
            model: config.model || { provider: '', model: '', reasoningEffort: '' },
            dualEval: config.dualEval || null,
            isBuiltin: false
        };
        return this.save();
    },
    updateWorkflow(name, config) {
        if (!Object.hasOwn(this.data.workflows, name)) return false;
        const previous = this.data.workflows[name];
        const next = { ...previous, ...config };
        this.data.workflows[name] = next;
        try {
            if (this.save() === true) return true;
        } catch (error) {
            if (this.data.workflows[name] === next) this.data.workflows[name] = previous;
            throw error;
        }
        if (this.data.workflows[name] === next) this.data.workflows[name] = previous;
        return false;
    },
    deleteWorkflow(name) {
        const wf = this.data.workflows[name];
        if (!wf || wf.isBuiltin) return false;
        delete this.data.workflows[name];
        if (this.data.activeWorkflow === (wf.id || name)) {
            this.data.activeWorkflow = 'fast';
        }
        return this.save();
    },
    // 获取所有工作流列表
    getAll() {
        return Object.entries(this.data.workflows).map(([name, wf]) => ({
            ...wf, name
        }));
    }
};
WorkflowManager.init();
