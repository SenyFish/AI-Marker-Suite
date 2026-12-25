function normalizeChatCompletionsEndpoint(rawUrl) {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        if (!/^https?:$/i.test(u.protocol)) return trimmed;
        const cleanPath = u.pathname.replace(/\/+$/, '');
        if (!cleanPath) {
            if (u.hostname === 'api.deepseek.com') {
                u.pathname = '/chat/completions';
            } else {
                u.pathname = '/v1/chat/completions';
            }
            return u.href;
        }
        if (/\/v\d+$/i.test(cleanPath) || /\/compatible-mode\/v\d+$/i.test(cleanPath) || /\/api\/v\d+$/i.test(cleanPath)) {
            u.pathname = cleanPath + '/chat/completions';
            return u.href;
        }
        return trimmed;
    } catch (_) {
        return trimmed;
    }
}

function detectBase64ImageMime(base64Data) {
    if (typeof base64Data !== 'string') return 'image/png';
    if (base64Data.startsWith('/9j/')) return 'image/jpeg';
    if (base64Data.startsWith('UklGR')) return 'image/webp';
    if (base64Data.startsWith('R0lGOD')) return 'image/gif';
    return 'image/png';
}

function validateModelEndpoint(endpoint) {
    let url;
    try {
        url = new URL(endpoint);
    } catch {
        throw new Error('请填写完整的模型接口地址');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('模型接口须为不含登录信息的 HTTP 或 HTTPS 地址');
    }
    // 旧版配置和导入的自定义端点都不能把答卷发送到已停用的服务。
    if (/(?:^|\.)five-plus-one\.(?:com|github\.io)\.*$/i.test(url.hostname)) {
        throw new Error('该服务已停用，请选择 DeepSeek、Kimi 或自定义接口');
    }
    return url.href;
}

// ========== 废图闸（工单①：图片进 AI 请求前的尺寸护栏）==========
// 实测事故：取图链把 942×4 的裁剪残片发给 API，触发
// 「Image dimensions are too small. Minimum allowed dimension: 14 pixels」整单 400 暂停。
// 规则：宽或高 <15px（API 地板 14px +1 安全边距）或极端比例 >100:1 的图片按废图剔除；
// 无法解析尺寸（未知格式）不误杀，按可用保留（合法长条题块图比例远低于 100:1）。
// 剔除后无图 = 显式失败（宁可不取，绝不让 AI 对空图盲评）。
function probeImageDimensions(data) {
    try {
        if (typeof data !== 'string' || !data) return null;
        let b64 = data;
        if (b64.slice(0, 5) === 'data:') {
            const comma = b64.indexOf(',');
            if (comma === -1) return null;
            b64 = b64.slice(comma + 1);
        }
        if (typeof atob !== 'function') return null;
        const bin = atob(b64);
        const b = i => bin.charCodeAt(i) & 0xff;
        const be16 = i => (b(i) << 8) | b(i + 1);
        const be32 = i => (((b(i) << 24) >>> 0) + (b(i + 1) << 16) + (b(i + 2) << 8) + b(i + 3)) >>> 0;
        // PNG：签名 8 字节，IHDR 宽/高在偏移 16..23（大端 32 位）
        if (bin.length >= 24 && b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) {
            return { width: be32(16), height: be32(20) };
        }
        // GIF：'GIF8'，宽/高在偏移 6..9（小端 16 位）
        if (bin.length >= 10 && b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46) {
            return { width: b(6) | (b(7) << 8), height: b(8) | (b(9) << 8) };
        }
        // JPEG：扫描 SOF 段取宽高
        if (bin.length >= 4 && b(0) === 0xff && b(1) === 0xd8) {
            let i = 2;
            while (i + 9 < bin.length) {
                if (b(i) !== 0xff) { i++; continue; }
                const marker = b(i + 1);
                if (marker === 0xff) { i++; continue; }
                if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
                if (marker === 0xd9 || marker === 0xda) break;
                const segLen = be16(i + 2);
                // SOF0..SOF15（DHT/JPG/DAC 除外）：段内偏移 5..8 为高×宽（大端 16 位）
                if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                    return { width: be16(i + 7), height: be16(i + 5) };
                }
                if (segLen < 2) break;
                i += 2 + segLen;
            }
            return null;
        }
        // WebP：RIFF....WEBP + VP8 / VP8L / VP8X 三种头
        if (bin.length >= 30 && b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 &&
            b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50) {
            const four = bin.slice(12, 16);
            if (four === 'VP8X') {
                return { width: 1 + (b(24) | (b(25) << 8) | (b(26) << 16)), height: 1 + (b(27) | (b(28) << 8) | (b(29) << 16)) };
            }
            if (four === 'VP8 ') {
                return { width: (b(26) | (b(27) << 8)) & 0x3fff, height: (b(28) | (b(29) << 8)) & 0x3fff };
            }
            if (four === 'VP8L') {
                const bits = (b(21) | (b(22) << 8) | (b(23) << 16) | (b(24) << 24)) >>> 0;
                return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
            }
            return null;
        }
        return null;
    } catch (e) {
        return null;
    }
}

function filterUsableImagesForAI(list) {
    const kept = [];
    const removed = [];
    (list || []).forEach((item, index) => {
        if (typeof item !== 'string' || !item.trim()) {
            removed.push({ index, reason: '空图片数据' });
            return;
        }
        const size = probeImageDimensions(item);
        if (!size) {
            // 未知格式/尺寸不可解析：不误杀，保留
            kept.push(item);
            return;
        }
        const { width, height } = size;
        if (width < 15 || height < 15) {
            removed.push({ index, reason: `尺寸过小 ${width}×${height}（<15px）` });
            return;
        }
        const ratio = Math.max(width / height, height / width);
        if (ratio > 100) {
            removed.push({ index, reason: `极端比例 ${width}×${height}（${Math.round(ratio)}:1）` });
            return;
        }
        kept.push(item);
    });
    return { kept, removed };
}

// ========== 通用 AI 请求函数 ==========
function isBillingLimitError(status, code) {
    return status === 402 || ['insufficient_user_quota', 'insufficient_token_quota',
        'insufficient_quota', 'billing_hard_limit_reached'].includes(code);
}

function isAIContentFilter(payload) {
    const error = payload?.error ?? payload;
    if (/^content_filter$/i.test(payload?.choices?.[0]?.finish_reason || payload?.finish_reason)) return true;
    if (/^content_filter$/i.test(error?.code) || /^content_filter$/i.test(error?.type)) return true;
    const message = typeof error === 'string' ? error : error?.message;
    return typeof message === 'string' && /\bcontent_filter\b/i.test(message);
}

// 只读取失败回调中的错误和结束原因，避免将未完成的评分正文送入预览。
function hasContentFilterFailure(text) {
    if (typeof text !== 'string' || !/\bcontent_filter\b/i.test(text)) return false;
    try { return isAIContentFilter(JSON.parse(text)); }
    catch (_) {
        if (text.trim() === 'content_filter') return true;
        return text.split('\n').some(line => {
            if (!line.trimStart().startsWith('data:')) return false;
            try { return isAIContentFilter(JSON.parse(line.trimStart().slice(5))); }
            catch (_) { return false; }
        });
    }
}

function aiContentFilterError(status) {
    return Object.assign(new Error(AI_CONTENT_FILTER_MESSAGE), { code: 'AI_CONTENT_FILTER', status });
}

function aiHttpErrorMessage(status, billingLimit, modelError) {
    if (billingLimit) return '当前批改账户额度不足';
    if (modelError === 'AI_MODEL_ACCESS') return '当前令牌无权使用此模型，请切换模型';
    if (modelError === 'AI_MODEL_UNAVAILABLE') return '当前模型暂不可用，请切换模型';
    if (status === 429) return 'AI 服务繁忙，请稍后继续批改';
    if (status >= 500) return 'AI 服务暂时不可用，请稍后继续批改';
    if (status === 401) return 'AI 服务连接已失效，请检查账号连接或 API 密钥';
    return 'AI 服务暂时无法完成批改，请检查线路和模型设置';
}

function aiHttpModelError(status, code, detail) {
    if (status === 403 && (code === 'model_access_denied' || /令牌无权访问模型|token.*(?:not allowed|no access).*model/i.test(detail))) {
        return 'AI_MODEL_ACCESS';
    }
    if (code === 'model_not_found' || code === 'model_not_available' || code === 'model_not_supported') return 'AI_MODEL_UNAVAILABLE';
    return undefined;
}

function callAIOnce(prompt, base64DataArray, config, onStreamUpdate, extraImages, maxTokens) {
    const fail = error => withGradingModel(error, config);
    const apiKey = config.apiKey;
    const signal = config.signal || window.aiGradingState.abortController?.signal;
    let abortRequest, timeout, diagnosticRequest, diagnosticUsage, diagnosticResponseText;
    let diagnosticOutcome = 'error';
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('用户主动暂停'));
        // 合并额外图片（来自题目/答案/评分标准）+ 学生答题卡图片
        const studentImages = base64DataArray || [];
        const references = extraImages || [];
        var allImages = references.concat(studentImages);
        // 废图闸（请求组装汇聚点，工单①）：剔除尺寸异常的裁剪残片，防止 API 400 整单暂停。
        // main.js 下载循环已前置剔除；此处兜底覆盖回评/纠错等所有调用链。
        const rawImageCount = (allImages && allImages.length) || 0;
        const imgGate = filterUsableImagesForAI(allImages);
        const studentGate = filterUsableImagesForAI(studentImages);
        if (imgGate.removed.length > 0) {
            console.warn(`⚠️ [废图剔除] ${imgGate.removed.length} 张废图不进 AI 请求: ` +
                imgGate.removed.map(r => `#${r.index} ${r.reason}`).join('；'));
            allImages = imgGate.kept;
        }
        if ((studentImages.length > 0 && studentGate.kept.length === 0)
            || (config.gradingRequest && !config[STUDENT_GRADING_EVIDENCE] && studentGate.kept.length === 0)
            || (allImages.length === 0 && rawImageCount > 0)) {
            // 剔除后无图 = 显式失败（宁可不取）：绝不让 AI 对空图评分
            return reject(Object.assign(
                new Error('答题卡图片均不可用（废图剔除后无有效图片），请人工核查后继续批改'),
                { code: 'AI_IMAGE_INVALID', imageGateReasons: studentGate.removed.map(item => item.reason) }
            ));
        }
        // 部分剔除时必须告知 AI 只剩残卷（返修②）：误杀真面板时 AI 不得对残卷"照常出分"而不知情。
        // 剔除计数三来源合并：本层兜底剔除 + main.js 主流程剔除（config，显式 0 权威）+ 回评/纠错剔除（aiGradingState 兜底）
        const preRemoved = (config && config.imageGateRemovedCount != null) ? config.imageGateRemovedCount
            : ((typeof window !== 'undefined' && window.aiGradingState && window.aiGradingState.imageGateRemovedCount) || 0);
        const removedNote = imgGate.removed.length + (preRemoved || 0);
        const promptText = (removedNote > 0 && allImages.length > 0)
            ? `${prompt}\n\n【图片说明】已剔除 ${removedNote} 张废图（尺寸异常），请基于剩余图片评判。`
            : prompt;
        const messageContent = [{ type: "text", text: promptText }];
        const removedIndexes = new Set(imgGate.removed.map(item => item.index));
        references.concat(studentImages).forEach((base64Data, index) => {
            if (removedIndexes.has(index)) return;
            if (config.gradingRequest || references.length > 0) messageContent.push({ type: 'text', text: index < references.length
                ? '以下图片是教师提供的参考资料（题目、参考答案或评分标准），不属于学生作答，不能据此认定学生写出了答案。'
                : '以下图片是本次待批改的学生答卷。只评分学生实际写出的内容；答卷上的印刷题干与预印图形不属于学生作答。' });
            messageContent.push({ type: "image_url", image_url: { url: `data:${detectBase64ImageMime(base64Data)};base64,${base64Data}` } });
        });

        const requestBody = {
            model: config.model,
            messages: [{ role: "user", content: messageContent }],
            stream: true
        };
        if (maxTokens !== null) requestBody.max_tokens = maxTokens;

        // 如果配置了思考链深度，添加 reasoning_effort 参数
        if (config.reasoningEffort === 'disabled') {
            if (!/^(?:ling|kimi|deepseek)(?:-|$)/i.test(config.model || '')) return reject(new Error('关闭长思考选项目前仅支持 Kimi / DeepSeek / Ling 模型'));
            requestBody.thinking = { type: 'disabled' };
        } else if (config.reasoningEffort) {
            requestBody.reasoning_effort = config.reasoningEffort;
        }

        console.log('📤 发送模型请求', formatGradingModel(config));

        if (typeof DiagnosticLog !== 'undefined') {
            diagnosticRequest = DiagnosticLog.request(config.diagnosticCallId, config, requestBody);
        }

        let fullText = '';
        let buffer = '';
        let settled = false;
        let progressCallCount = 0;
        let finishReason = null;
        let usage = null;
        let reasoningChars = 0;
        let streamError = null;
        let contentFiltered = false;
        let streamDone = false;
        let sawSSE = false;
        let receivedHeaders = false;
        let receivedResponse = false;
        let parsedResponseLength = 0;

        function hasResponse(res) {
            return !!(receivedResponse || receivedHeaders || parsedResponseLength || res?.status || res?.responseHeaders
                || res?.responseText || res?.response || res?.loaded > 0);
        }

        function consumeResponse(responseText, final = false) {
            parseSSEBuffer(responseText.slice(parsedResponseLength));
            parsedResponseLength = responseText.length;
            if (final && buffer.trim()) parseSSEBuffer('\n');
        }

        function parseSSEBuffer(chunk) {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (let line of lines) {
                line = line.trim();
                if (!line.startsWith('data:')) continue;
                sawSSE = true;
                const dataStr = line.substring(5).trim();
                if (dataStr === '[DONE]') { streamDone = true; continue; }
                if (!dataStr) continue;
                try {
                    const parsed = JSON.parse(dataStr);
                    contentFiltered ||= isAIContentFilter(parsed);
                    if (contentFiltered) continue;
                    if (parsed.error) streamError = parsed.error.message || '流式响应错误';
                    const choice = parsed.choices?.[0];
                    if (choice?.finish_reason) finishReason = choice.finish_reason;
                    if (parsed.usage) usage = parsed.usage;
                    reasoningChars += (choice?.delta?.reasoning_content || '').length;
                    const delta = choice?.delta?.content || '';
                    if (delta) {
                        fullText += delta;
                        if (onStreamUpdate) onStreamUpdate(fullText);
                    }
                } catch (e) {}
            }
        }

        // 部分脚本管理器在收到过滤事件后以连接中断或超时结束请求。
        function rejectTransportFailure(error, res) {
            const filtered = contentFiltered || hasContentFilterFailure(res?.responseText || buffer);
            reject(filtered ? aiContentFilterError(res?.status) : error);
        }

        const activeRun = typeof window === 'undefined' ? undefined : window.aiGradingState?.activeRun;
        const diagnosticRun = signal && activeRun?.controller.signal === signal ? activeRun : undefined;
        const diagnostic = diagnosticRun && typeof DiagnosticLog !== 'undefined' ? DiagnosticLog : undefined;
        const requestedAt = diagnostic ? Date.now() : 0;
        const reportTransport = (outcome, response) => {
            try {
                diagnostic.grading('model-transport-finished', diagnosticRun, {
                    outcome, httpStatus: Number.isInteger(response?.status) ? response.status : undefined,
                    elapsedMs: Date.now() - requestedAt,
                    responseChars: typeof response?.responseText === 'string' ? response.responseText.length : undefined,
                    progressCallbacks: progressCallCount,
                });
            } catch (_) { /* 诊断信息与模型请求结果独立。 */ }
        };
        const targetEndpoint = validateModelEndpoint(normalizeChatCompletionsEndpoint(config.endpoint));
        const request = GM_xmlhttpRequest({
            method: 'POST',
            url: targetEndpoint,
            redirect: 'error',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            data: JSON.stringify(requestBody),
            timeout: 120000,
            onreadystatechange(res) {
                if (res.readyState === 2) diagnosticRequest?.response(res);
                if (res.readyState >= 2 && (res.status || res.responseHeaders)) receivedResponse = true;
                if (res.readyState >= 2 && res.status >= 200 && res.status < 300) receivedHeaders = true;
            },
            onprogress: function(res) {
                if (hasResponse(res)) receivedResponse = true;
                if (res.status >= 200 && res.status < 300) receivedHeaders = true;
                if (res.responseText) {
                    progressCallCount++;
                    if (progressCallCount === 1) {
                        console.log('✅ [诊断] onprogress 已触发，当前环境支持流式输出');
                    }
                    if (!settled && !signal?.aborted) {
                        if (diagnosticRequest) diagnosticResponseText = res.responseText;
                        consumeResponse(res.responseText);
                    }
                }
            },
            onload: function(res) {
                if (settled) return;
                settled = true;
                diagnosticRequest?.response(res);
                if (diagnostic) reportTransport('response', res);
                const responseText = res.responseText || '';
                if (diagnosticRequest) diagnosticResponseText = responseText;
                console.log(`✅ [诊断] onload 触发 — HTTP状态: ${res.status}, onprogress累计触发次数: ${progressCallCount}, 响应长度: ${responseText.length} 字节`);
                if (res.status < 200 || res.status >= 300) {
                    if (contentFiltered || hasContentFilterFailure(responseText)) return reject(aiContentFilterError(res.status));
                    let errorMsg = responseText || res.statusText;
                    let errorCode;
                    const responseStarted = receivedHeaders || sawSSE || /^\s*data:/m.test(responseText) || /^\s*data:/.test(buffer);
                    try {
                        const errObj = JSON.parse(responseText);
                        if (errObj.error?.message) errorMsg = errObj.error.message;
                        errorCode = errObj.error?.code || errObj.error?.type;
                    } catch (e) {}
                    console.error('❌ [诊断] 模型请求返回 HTTP', res.status, formatGradingModel(config));

                    const billingLimit = isBillingLimitError(res.status, errorCode);
                    if (billingLimit) showInsufficientBalanceDialog();
                    const modelError = aiHttpModelError(res.status, errorCode, errorMsg);
                    const error = new Error(aiHttpErrorMessage(res.status, billingLimit, modelError));
                    error.status = res.status;
                    error.code = billingLimit ? 'BILLING_LIMIT' : modelError;
                    error.responseStarted = responseStarted;
                    error.routeUnavailable = !billingLimit && !responseStarted && ([502, 503].includes(res.status)
                        || ([403, 451].includes(res.status) && /<html|<!doctype/i.test(responseText)));
                    return reject(error);
                }

                consumeResponse(responseText, true);

                if (!fullText && responseText) {
                    console.log('📝 [诊断] SSE解析无结果，尝试解析为普通JSON响应...');
                    try {
                        const jsonObj = JSON.parse(responseText);
                        contentFiltered ||= isAIContentFilter(jsonObj);
                        if (jsonObj.error) streamError = jsonObj.error.message || '响应错误';
                        if (jsonObj.usage) usage = jsonObj.usage;
                        if (jsonObj.choices && jsonObj.choices[0]) {
                            finishReason = jsonObj.choices[0].finish_reason || finishReason;
                            if (jsonObj.choices[0].message && jsonObj.choices[0].message.content) {
                                fullText = jsonObj.choices[0].message.content;
                            } else if (jsonObj.choices[0].delta && jsonObj.choices[0].delta.content) {
                                fullText = jsonObj.choices[0].delta.content;
                            }
                        }
                        if (!fullText && jsonObj.content) {
                            fullText = jsonObj.content;
                        }
                    } catch (e) {}
                }

                if (contentFiltered) return reject(aiContentFilterError(res.status));
                if (progressCallCount === 0 && typeof fullText === 'string' && fullText && onStreamUpdate) {
                    onStreamUpdate(fullText);
                }

                console.log('[AI响应]', { finishReason, usage, reasoningChars, contentChars: fullText.length });
                diagnosticUsage = usage;
                if (streamError) return reject(Object.assign(new Error('模型返回异常'), { code: 'AI_RESPONSE_INVALID' }));
                if (finishReason === 'length') {
                    const error = new Error(maxTokens === null
                        ? 'AI回答达到接口输出上限，结果不完整；请检查模型设置后继续批改'
                        : 'AI回答达到设定的输出上限，结果不完整');
                    error.code = 'OUTPUT_TRUNCATED';
                    if (Number.isSafeInteger(usage?.completion_tokens) && usage.completion_tokens > 0) {
                        error.completionTokens = usage.completion_tokens;
                    }
                    return reject(error);
                }
                if (finishReason && finishReason !== 'stop') return reject(Object.assign(new Error('AI响应未正常完成'), { code: 'AI_RESPONSE_INVALID' }));
                if (sawSSE && !finishReason && !streamDone) return reject(Object.assign(new Error('AI响应未完整结束，请检查网络后继续批改'), { code: 'AI_RESPONSE_INCOMPLETE' }));
                if (typeof fullText !== 'string' || !fullText.trim()) return reject(Object.assign(new Error('AI未返回可用内容，请检查模型输出设置'), { code: 'AI_RESPONSE_INVALID' }));
                diagnosticOutcome = 'success';
                resolve(fullText);
            },
            onerror: function(res) {
                if (settled) return;
                settled = true;
                diagnosticOutcome = 'network-error';
                if (diagnostic) reportTransport('network-error', res);
                const error = Object.assign(new Error('网络连接中断，请检查网络后重试'), { code: 'AI_NETWORK' });
                error.routeUnavailable = !hasResponse(res);
                rejectTransportFailure(error, res);
            },
            onabort(res) {
                if (settled) return;
                settled = true;
                diagnosticOutcome = 'cancelled';
                if (diagnostic) reportTransport('aborted');
                if (signal?.aborted) return reject(new Error('用户主动暂停'));
                rejectTransportFailure(Object.assign(new Error('网络连接中断，请检查网络后重试'), { code: 'AI_NETWORK' }), res);
            },
            ontimeout: function(res) {
                if (settled) return;
                settled = true;
                diagnosticOutcome = 'timeout';
                if (diagnostic) reportTransport('timeout', res);
                rejectTransportFailure(Object.assign(new Error('请求超时'), { code: 'AI_TIMEOUT', responseStarted: hasResponse(res) }), res);
            }
        });

        // Tampermonkey redirects are blocked in fetch mode, whose Chrome timeout is handled here.
        if (!settled) timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            diagnosticOutcome = 'timeout';
            if (diagnostic) reportTransport('timeout');
            rejectTransportFailure(Object.assign(new Error('请求超时'), { code: 'AI_TIMEOUT', responseStarted: hasResponse() }));
            request.abort();
        }, 120000);

        if (signal) {
            abortRequest = () => {
                if (!settled) {
                    settled = true;
                    diagnosticOutcome = 'cancelled';
                    if (diagnostic) reportTransport('aborted');
                    request.abort();
                    reject(new Error('用户主动暂停'));
                }
            };
            signal.addEventListener('abort', abortRequest, { once: true });
        }
    }).catch(error => { throw fail(error); }).finally(() => {
        diagnosticRequest?.finish(diagnosticOutcome, diagnosticUsage, diagnosticResponseText);
        if (timeout !== undefined) clearTimeout(timeout);
        if (abortRequest) signal?.removeEventListener('abort', abortRequest);
    });
}

// ========== 带重试的 AI 请求包装 ==========
function getOutputLimitPolicy(key) {
    if (!key) return null;
    const state = window.aiGradingState;
    if (!state.outputLimitPolicy || state.outputLimitPolicy.key !== key) {
        state.outputLimitPolicy = { key, recent: [], useProviderDefault: false };
    }
    return state.outputLimitPolicy;
}

function recordOutputLimitOutcome(config) {
    if (!config.outputLimitKey || config.outputLimitEnabled === false) return;
    const policy = getOutputLimitPolicy(config.outputLimitKey);
    policy.recent.push(Boolean(config.outputObservation?.upgraded));
    if (policy.recent.length > 5) policy.recent.shift();
    if (policy.recent.length === 5 && policy.recent.filter(Boolean).length >= 3) {
        policy.useProviderDefault = true;
    }
}

// ========== 瞬态错误退避重试（#211） ==========
// 超时 / 模型返回空内容 / 流式未完整结束，此前是零重试直接抛错 -> 主流程暂停，
// 请求重试设置（默认退避 5s/10s/15s）。
function classifyTransientError(error, policy) {
    const msg = (error && error.message) || '';
    if (msg.indexOf('用户主动暂停') !== -1) return null;              // 用户操作，不重试
    if (error?.code === 'AI_CONTENT_FILTER') return '触发内容过滤';
    if (error?.code === 'AI_NETWORK') return error.routeUnavailable ? '网络连接中断' : null;
    if (msg.indexOf('请求超时') !== -1) {
        // 超时时服务端可能仍在生成，重试会重复计费 —— 由 retryOnTimeout 控制
        return policy.retryOnTimeout ? '请求超时' : null;
    }
    if (msg.indexOf('AI未返回可用内容') !== -1) {
        return policy.retryOnEmpty ? '模型返回空内容' : null;
    }
    if (msg.indexOf('未完整结束') !== -1) return '响应未完整结束';
    if (error?.code === 'AI_RESPONSE_INVALID') return '暂未获得有效评分';
    return null;
}

// 每次先遵循用户设置。截断重试遵循模型支持的输出参数。
async function callAI(prompt, base64DataArray, config, onStreamUpdate, extraImages) {
    const inputConfig = config || {};
    const gradingState = typeof window !== 'undefined' ? window.aiGradingState : undefined;
    console.log('[AI请求] 进入调用', {
        provider: inputConfig.provider || '',
        model: inputConfig.model || '',
        imageCount: Array.isArray(base64DataArray) ? base64DataArray.length : 0,
        hasApiKey: Boolean(inputConfig.apiKey)
    });
    config = { ...inputConfig, signal: inputConfig.signal || gradingState?.abortController?.signal };
    if (typeof DiagnosticLog !== 'undefined') config.diagnosticCallId = DiagnosticLog.traceId();
    const unattendedBudget = config.unattendedRetryBudget;
    const retryPolicy = getRetryPolicy(config);
    const budget = unattendedBudget ? null : config.requestBudget;
    if (budget) budget.remaining = Math.min(budget.remaining, retryPolicy.maxRetries + 1);
    const policy = getOutputLimitPolicy(config.outputLimitKey);
    const configuredLimit = Number(config.maxOutputTokens);
    let maxTokens = config.outputLimitEnabled === false || policy?.useProviderDefault
        ? null : (Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 2048);
    let retriedWithProviderDefault = false;
    let serverRetried = 0;
    let transientRetried = 0;
    for (let attempt = 0; ; attempt++) {
        if (config.signal?.aborted) throw new Error('用户主动暂停');
        requireGradingRequestSettings(config);
        if (budget && budget.remaining-- <= 0) throw withGradingModel(new Error('AI请求次数已达到上限'), config);
        try {
            const result = await callAIOnce(prompt, base64DataArray, config, onStreamUpdate, extraImages, maxTokens);
            if (retriedWithProviderDefault && config.outputObservation) config.outputObservation.upgraded = true;
            return result;
        } catch (error) {
            withGradingModel(error, config);
            if (config.signal?.aborted) throw error;
            const canRetry = unattendedBudget ? unattendedBudget.remaining > 0
                : attempt < retryPolicy.maxRetries && (!budget || budget.remaining > 0);
            if (!canRetry) throw error;
            if (error.code === 'OUTPUT_TRUNCATED' && maxTokens !== null) {
                if (unattendedBudget && !await unattendedBudget.retry(undefined, 'output-limit')) throw error;
                retriedWithProviderDefault = true;
                maxTokens = null;
                if (typeof DiagnosticLog !== 'undefined') DiagnosticLog.record('core/ai-engine.js', '重试模型请求', {
                    callId: config.diagnosticCallId, reason: '输出达到上限',
                });
                if (onStreamUpdate) onStreamUpdate('回答较长，正在继续分析…');
                continue;
            }
            // 5xx/429 可重试：最多2次，递增延迟（504等瞬态错误常需更长恢复窗口）
            const isServerError = error.code !== 'BILLING_LIMIT' && error.code !== 'AI_CONTENT_FILTER' &&
                (error.status === 429 || (error.status >= 500 && error.status < 600));
            const reason = classifyTransientError(error, retryPolicy);
            if (unattendedBudget) {
                if ((isServerError || reason || (error.routeUnavailable && !error.status))
                    && await unattendedBudget.retry(undefined, error.status || reason || 'network')) continue;
                throw error;
            }
            if (isServerError && serverRetried < 2) {
                serverRetried++;
                const delay = error.status === 429 ? 5000 : (serverRetried === 1 ? 2000 : 5000);
                console.warn(`⚠️ [callAI] 服务端错误 ${error.status}，${delay}ms 后重试（第${serverRetried}次）`);
                if (typeof DiagnosticLog !== 'undefined') DiagnosticLog.record('core/ai-engine.js', '重试模型请求', {
                    callId: config.diagnosticCallId, reason: 'HTTP 响应错误', httpStatus: error.status, delayMs: delay,
                });
                await abortableGradingDelay(delay, config.signal);
                continue;
            }
            if (reason) {
                const delay = retryPolicy.backoffBaseMs * ++transientRetried;
                if (typeof DiagnosticLog !== 'undefined') DiagnosticLog.record('core/ai-engine.js', '重试模型请求', {
                    callId: config.diagnosticCallId, reason, delayMs: delay,
                });
                onStreamUpdate?.(`${reason}，${Math.round(delay / 1000)} 秒后自动重试（${attempt + 1}/${retryPolicy.maxRetries}）…`);
                await abortableGradingDelay(delay, config.signal);
                continue;
            }
            throw error;
        }
    }
    throw new Error('AI请求次数已达到上限');
}

async function callAIWithRetry(prompt, base64DataArray, config, onStreamUpdate, extraImages) {
    return callAI(prompt, base64DataArray, config, onStreamUpdate, extraImages);
}

// ========== 双评引擎 ==========
// 双评合并取整策略（工单②）：wf.dualEval.mergeMode ∈ round | floor | ceil | min | max
//   round（默认）= 平均后四舍五入到评分梯度
//   floor / ceil = 平均后向下/向上取整到评分梯度（强制取整方法，不受 scoring.roundMethod 影响）
//   min / max = 取两模型低分/高分（不平均），外向吸附：min→floor（只降不升）、max→ceil（只升不降）
//     ——「取低分」绝不输出高于低分的值、「取高分」绝不输出低于高分的值（返修①，教师语义优先）
//     迁移影响：早期预览批 min/max 曾按 scoring.roundMethod 吸附，脱梯度分数的合并结果将变化（已在 CHANGELOG 注明）
//     交互规则（N3）：**钳制最高优先**——越界输入（如 max 侧超过单元满分）本身非法，
//     满分钳制覆盖外向承诺：max(8.8, 8.6) 满分 8 → 8（宁可压回满分也不输出越界值）；
//     合法输入（≤满分、≥0）下的外向语义不受影响
// 所有模式共用同一套步长吸附 + 满分钳制（ScoreCalculator.round 第三参）；
// 缺分（单侧 null/undefined 直取对侧、不吸附）与 NaN 传染语义与历史一致，不在此放松。
function mergeDualValue(scoreA, scoreB, snap, maxScore, mergeMode) {
    const mode = mergeMode || 'round';
    let raw;
    let method = 'round';
    if (mode === 'min') {
        raw = Math.min(scoreA, scoreB);
        // 外向吸附（返修①）：「取低分」只降不升 —— floor 到梯度，
        // 此前用 round 会把 min(1.5, 2) 抬成 2（取低分输出高分），违背教师承诺
        method = 'floor';
    } else if (mode === 'max') {
        raw = Math.max(scoreA, scoreB);
        // 外向吸附（返修①）：「取高分」只升不降 —— ceil 到梯度（round 会把 max 压低）
        method = 'ceil';
    } else {
        raw = (scoreA + scoreB) / 2;
        if (mode === 'floor') method = 'floor';
        else if (mode === 'ceil') method = 'ceil';
    }
    // 钳制最高优先（N3）：外向吸附后再钳制 [0, maxScore]——越界输入非法，钳制覆盖外向承诺
    return ScoreCalculator.round(raw, { roundStep: (snap && snap.roundStep) || 1, roundMethod: method }, maxScore);
}

// 双评小题分数合并（按 mergeMode 合并；评语有差异时并列两份）
function mergeDualSubScores(detailA, detailB, scoringConfig, mergeMode) {
    if (!detailA?.subScores || !detailB?.subScores ||
        detailA.subScores.length !== detailB.subScores.length) {
        return detailA?.subScores || null;
    }
    return detailA.subScores.map((sqA, i) => {
        const sqB = detailB.subScores[i];
        // 按小题取整步长合并（mergeMode 缺省 = round 时与历史 Math.round 平均逐值一致）
        const roundStep = sqA.roundStep || scoringConfig?.units?.[i]?.roundStep || scoringConfig?.roundStep || 1;
        const roundMethod = scoringConfig?.roundMethod || 'round';
        const unitMax = sqA.maxScore ?? sqB.maxScore;
        const mergedScore = (sqA.score !== null && sqA.score !== undefined && sqB.score !== null && sqB.score !== undefined)
            ? mergeDualValue(sqA.score, sqB.score, { roundStep, roundMethod }, unitMax, mergeMode)
            : (sqA.score ?? sqB.score);
        // 按评语内容决定是否并列（与给分是否相同无关）：措辞不同就都展示
        const cA = (sqA.comment || '').trim();
        const cB = (sqB.comment || '').trim();
        let comment = cA || cB;
        if (cA && cB && cA !== cB) {
            comment = `A: ${cA}；B: ${cB}`;
        }
        return { ...sqA, score: mergedScore, comment };
    });
}

// 双评详情重建：分数计算/评分依据必须与合并后的分数一致，不能沿用单模型原文
function buildDualEvalDetail(detailA, detailB, finalSubScores, finalScore, mergeMode) {
    const sections = { ...(detailA?._sections || {}) };
    if (finalSubScores && finalSubScores.length > 0) {
        const parts = finalSubScores.map(s =>
            `${s.label}得分${(s.score !== null && s.score !== undefined) ? s.score + '分' : '—'}`);
        sections['分数计算'] = `${parts.join(' + ')} = 总得分${finalScore}分`;
    } else {
        const mergeLabel = mergeMode === 'min' ? '双评取低分' : mergeMode === 'max' ? '双评取高分' : '双评平均';
        sections['分数计算'] = `${mergeLabel} = 总得分${finalScore}分`;
    }
    sections['评分依据'] = [[detailA, '模型A'], [detailB, '模型B']].flatMap(([detail, label]) => {
        const basis = detail?._sections?.['评分依据'];
        if (!basis) return [];
        const target = formatGradingModel(detail.gradingModel);
        return [`【${label}】${target ? ' ' + target : ''}\n${basis}`];
    }).join('\n\n');
    return {
        sections,
        scoringBasis: sections['评分依据'],
        calculation: sections['分数计算'],
        comment: sections['评分依据']
    };
}

function dualModelFailure(errors) {
    const settingsChanged = errors.find(error => error.code === 'GRADING_SETTINGS_CHANGED');
    if (settingsChanged) return settingsChanged;
    if (errors.length === 1) return errors[0];
    const error = new AggregateError(errors, '双评未能完成');
    error.code = 'DUAL_MODEL_FAILURE';
    if (errors.every(item => item.code === 'GRADING_SCORE_INVALID')) error.scoreInvalid = true;
    return error;
}

async function callDualEvaluation(base64DataArray, config, onStreamUpdate) {
    const sourceWorkflow = config.workflowSnapshot || WorkflowManager.getWorkflow(config.workflowId);
    const workflow = sourceWorkflow ? JSON.parse(JSON.stringify(sourceWorkflow)) : null;
    if (!workflow || !workflow.dualEval || !workflow.dualEval.enabled) {
        // 非双评模式，走普通流程
        return callAIGrading(base64DataArray, config, onStreamUpdate);
    }

    config = await readStudentGradingEvidence(base64DataArray, config, onStreamUpdate);
    const evidence = config[STUDENT_GRADING_EVIDENCE];
    if (evidence?.status === '未作答') return makeBlankGradingResult(config);

    const dualConfig = workflow.dualEval;
    const arbitrationSnapshot = ProviderManager.getCallConfig(dualConfig.arbitration?.provider, dualConfig.arbitration?.model);
    const threshold = dualConfig.threshold != null ? dualConfig.threshold : 2;

    // 获取主模型和副模型配置
    const primaryConfig = ProviderManager.getCallConfig(
        workflow.model.provider, workflow.model.model
    );
    if (primaryConfig && workflow.model.reasoningEffort) {
        primaryConfig.reasoningEffort = workflow.model.reasoningEffort;
    }
    const secondaryConfig = ProviderManager.getCallConfig(
        dualConfig.secondary?.provider, dualConfig.secondary?.model
    );
    if (secondaryConfig && dualConfig.secondary.reasoningEffort) {
        secondaryConfig.reasoningEffort = dualConfig.secondary.reasoningEffort;
    }

    const selectedSides = [[workflow.model, primaryConfig, 'a'], [dualConfig.secondary, secondaryConfig, 'b']];
    const unavailable = selectedSides.flatMap(([selection, callConfig, modelRole]) => callConfig ? []
        : [withGradingModel(Object.assign(new Error('双评模型配置不完整'), { code: 'AI_MODEL_UNAVAILABLE' }), { ...selection, modelRole })]);
    if (unavailable.length) throw dualModelFailure(unavailable);
    const sideConfig = (cfg, selection, modelRole) => ({
        ...config, provider: selection?.provider, ...cfg, modelRole
    });
    const sides = selectedSides.map(([selection, cfg, modelRole]) => sideConfig(cfg, selection, modelRole));
    const [configA, configB] = sides;

    console.log(`🔄 [双评] 启动双评模式 — 主模型: ${primaryConfig.model}, 副模型: ${secondaryConfig.model}, 阈值: ${threshold}分`);
    if (onStreamUpdate) onStreamUpdate('🔄 双评模式：正在并发调用两个模型...');

    // 并发调用（使用带重试的包装）
    const settled = await Promise.allSettled([
        callAIGrading(base64DataArray, configA, null),
        callAIGrading(base64DataArray, configB, null)
    ]);
    const [resultA, resultB] = settled;

    let scoreA = resultA.status === 'fulfilled' ? resultA.value.score : null;
    let scoreB = resultB.status === 'fulfilled' ? resultB.value.score : null;
    let detailA = resultA.status === 'fulfilled' ? resultA.value : null;
    let detailB = resultB.status === 'fulfilled' ? resultB.value : null;


    // 单侧解析为 null 时重试该侧一次（#287）：模型偶发格式漂移/漏段落不应让整批批改停摆。
    // 仅对「调用成功但解析失败」重试（rejected 的模型异常已走 callAIGrading 内部重试，不重复打）；
    // 重试仍不可解析则保留下方显式抛错，数据安全门不放松
    async function retryUnparsedSide(cfg, label, index) {
        console.warn(`⚠️ [双评] ${label} 结果不可解析（score=null），重试一次...`);
        if (onStreamUpdate) onStreamUpdate(`🔄 双评：${label}结果不可解析，正在重试...`);
        try {
            const r = await callAIGrading(base64DataArray, cfg, null);
            return (r && r.score !== null && r.score !== undefined) ? r : null;
        } catch (e) {
            console.warn(`⚠️ [双评] ${label} 重试失败:`, gradingFailureMessage(e));
            settled[index] = { status: 'rejected', reason: e };
            return null;
        }
    }
    if (!config.unattendedRetryBudget && scoreA === null && resultA.status === 'fulfilled') {
        detailA = await retryUnparsedSide(configA, '主模型', 0);
        scoreA = detailA ? detailA.score : null;
    }
    if (!config.unattendedRetryBudget && scoreB === null && resultB.status === 'fulfilled') {
        detailB = await retryUnparsedSide(configB, '副模型', 1);
        scoreB = detailB ? detailB.score : null;
    }

    const failed = [detailA, detailB].flatMap((detail, index) => {
        const outcome = settled[index];
        if (outcome.status === 'rejected') return [withGradingModel(outcome.reason, sides[index])];
        return (config.unattendedRetryBudget ? hasUsableGradingScores(detail) : Number.isFinite(detail?.score)) ? []
            : [withGradingModel(missingGradingScore(), sides[index])];
    });
    if (failed.length) throw dualModelFailure(failed);
    detailA = { ...detailA, gradingModel: gradingModelIdentity(configA) };
    detailB = { ...detailB, gradingModel: gradingModelIdentity(configB) };
    const modelA = detailA.gradingModel;
    const modelB = detailB.gradingModel;

    // 先检查原始两侧，再合并分数；不得用主模型的复述覆盖另一侧的空白或弃权结论。
    if (isAnswerStatusCheckEnabled(config) || evidence) requireCompatibleGradingEvidence(detailA, detailB, evidence ? undefined : config);

    const diff = Math.abs(scoreA - scoreB);
    const questionDiff = evidence?.questions ? Math.max(...detailA.subScores.map((unit, index) =>
        Math.abs(unit.score - detailB.subScores[index].score))) : 0;
    const arbitrationDiff = Math.max(diff, questionDiff);
    console.log(`🔄 [双评] 结果 — 主模型: ${scoreA}, 副模型: ${scoreB}, 分差: ${diff}`);

    // 分差在阈值内
    if (arbitrationDiff <= threshold) {
        // 总分合并同步走 mergeMode + roundStep 吸附 + 满分钳制（工单②；缺省 round 与原平均逐值一致）
        let finalScore = mergeDualValue(scoreA, scoreB, {
            roundStep: config.scoring?.roundStep || 1,
            roundMethod: config.scoring?.roundMethod || 'round'
        }, config.scoring?.maxScore, dualConfig.mergeMode);
        console.log(`✅ [双评] 分差在阈值内，合并分(${dualConfig.mergeMode || 'round'}): ${finalScore}`);

        // 处理分小题分数：对每个小题按 mergeMode 合并
        const finalSubScores = mergeDualSubScores(detailA, detailB, config.scoring, dualConfig.mergeMode);
        if (finalSubScores && detailA?.subScores && detailB?.subScores &&
            detailA.subScores.length === detailB.subScores.length) {
            console.log(`✅ [双评] 分小题平均: ${finalSubScores.map(s => s.label + '=' + s.score).join(', ')}`);

            // 总分与小题之和一致性校准（各自取整会导致偏差，以小题之和为准）
            const subSum = finalSubScores.reduce((s, u) => s + (u.score || 0), 0);
            const allScored = finalSubScores.every(u => u.score !== null && u.score !== undefined);
            if (allScored && Math.abs(subSum - finalScore) > 0.01) {
                console.warn(`⚠️ [双评] 小题之和(${subSum})与平均总分(${finalScore})不一致，以小题之和为准`);
                finalScore = subSum;
            }
        }

        // 详情重建：分数计算/评分依据跟随合并后的分数（不能沿用模型A原文）
        const detail = buildDualEvalDetail(detailA, detailB, finalSubScores, finalScore, dualConfig.mergeMode);

        // 勤勉度也取平均
        const avgDiligenceLevel = Math.round(((detailA?.diligenceLevel || 0) + (detailB?.diligenceLevel || 0)) / 2);
        const avgDiligenceReason = detailA?.diligenceLevel >= (detailB?.diligenceLevel || 0)
            ? (detailA?.diligenceReason || '') : (detailB?.diligenceReason || '');

        return {
            ...detailA,
            score: finalScore,
            rawScore: finalScore,
            subScores: finalSubScores,
            comment: detail.comment,
            scoringBasis: detail.scoringBasis,
            calculation: detail.calculation,
            _sections: detail.sections,
            diligenceLevel: avgDiligenceLevel,
            diligenceReason: avgDiligenceReason,
            dualEval: {
                scoreA, scoreB, diff, result: 'consensus', modelA, modelB,
                detailA: detailA?._sections || null,
                detailB: detailB?._sections || null,
                diligenceA: detailA?.diligenceLevel || 0,
                diligenceB: detailB?.diligenceLevel || 0
            }
        };
    }

    // 分差超阈值，触发三评仲裁
    console.log(`⚠️ [双评] 分差超阈值(${arbitrationDiff} > ${threshold})，启动三评仲裁...`);
    if (onStreamUpdate) onStreamUpdate(questionDiff > diff
        ? '小问评分有分歧，正在仲裁…' : `⚠️ 分差 ${diff} 分超阈值，正在进行三评仲裁...`);

    const arbConfig = arbitrationSnapshot;
    if (arbConfig && dualConfig.arbitration.reasoningEffort) {
        arbConfig.reasoningEffort = dualConfig.arbitration.reasoningEffort;
    }
    if (!arbConfig) {
        console.warn('⚠️ [三评] 仲裁模型配置不完整，按 mergeMode 合并 A/B');
        // 仲裁降级合并同步走 mergeMode + roundStep/roundMethod + 满分钳制（#289 二轮审计 A-1 + 工单②）
        const finalScore = mergeDualValue(scoreA, scoreB, {
            roundStep: config.scoring?.roundStep || 1,
            roundMethod: config.scoring?.roundMethod || 'round'
        }, config.scoring?.maxScore, dualConfig.mergeMode);
        const finalSubScores = mergeDualSubScores(detailA, detailB, config.scoring, dualConfig.mergeMode);
        const detail = buildDualEvalDetail(detailA, detailB, finalSubScores, finalScore, dualConfig.mergeMode);
        const avgLevel = Math.round(((detailA?.diligenceLevel || 0) + (detailB?.diligenceLevel || 0)) / 2);
        return {
            ...detailA,
            score: finalScore,
            rawScore: finalScore,
            subScores: finalSubScores,
            comment: detail.comment,
            scoringBasis: detail.scoringBasis,
            calculation: detail.calculation,
            _sections: detail.sections,
            diligenceLevel: avgLevel,
            diligenceReason: detailA?.diligenceReason || '',
            dualEval: { scoreA, scoreB, diff, result: 'average-fallback', modelA, modelB, detailA: detailA?._sections || null, detailB: detailB?._sections || null }
        };
    }

    const scoped = Boolean(evidence?.questions);
    const arbPrompt = scoped ? buildScopedQuestionScorePrompt(config, evidence, [detailA, detailB].map(detail =>
        detail.subScores.map(({ id, score }) => ({ id, score }))))
        : appendStudentGradingEvidence(buildArbitrationPrompt(config, detailA, detailB, threshold), evidence);
    const arbitration = { ...sideConfig(arbConfig, dualConfig.arbitration, 'arbitration'), gradingRequest: true };
    const arbResult = await callAIWithRetry(arbPrompt, evidence ? [] : base64DataArray, arbitration,
        scoped ? null : onStreamUpdate, collectFieldImages(config));

    // 多小题模式下用小题解析器，单题模式用结构化解析器
    const arbUnits = config.scoring?.units || [];
    const arbHasSub = arbUnits.length > 1 && detailA?.subScores && detailA.subScores.length > 0;
    let arbParsed;
    if (scoped) {
        arbParsed = parseScopedQuestionScores(arbResult, evidence, config);
    } else if (arbHasSub) {
        const arbSubQuestions = detailA.subScores.map(sq => ({ id: sq.id, label: sq.label, maxScore: sq.maxScore }));
        arbParsed = parseSubQuestionResponse(arbResult, { ...config, subQuestions: arbSubQuestions });
    } else {
        arbParsed = parseStructuredResponse(arbResult);
    }

    console.log(`✅ [三评] 仲裁结果: ${arbParsed.score}${arbHasSub ? '（多小题）' : ''}`);
    // 仲裁模型不评估勤勉度，取 A/B 平均
    const arbDiligenceLevel = Math.round(((detailA?.diligenceLevel || 0) + (detailB?.diligenceLevel || 0)) / 2);

    // 小题分兜底：仲裁漏给部分小题分时，用 A/B 合并结果补齐
    let arbSubScores = arbParsed.subScores || null;
    if (arbHasSub) {
        const fallbackSubScores = mergeDualSubScores(detailA, detailB, config.scoring, dualConfig.mergeMode);
        if (!arbSubScores && fallbackSubScores) {
            arbSubScores = fallbackSubScores;
            console.warn('⚠️ [三评] 仲裁未返回小题分，使用 A/B 合并结果兜底');
        } else if (arbSubScores && fallbackSubScores) {
            arbSubScores = arbSubScores.map((sq, i) => {
                if ((sq.score === null || sq.score === undefined) && fallbackSubScores[i]) {
                    console.warn(`⚠️ [三评] 仲裁缺少 ${sq.label} 小题分，使用 A/B 合并结果兜底`);
                    return { ...sq, score: fallbackSubScores[i].score, comment: fallbackSubScores[i].comment || sq.comment };
                }
                return sq;
            });
        }
    }

    // 总分与小题之和一致性校准（以小题之和为准，与共识路径规则一致）
    let arbFinalScore = arbParsed.score;
    if (arbSubScores && arbSubScores.length > 0) {
        const arbSubSum = arbSubScores.reduce((s, u) => s + (u.score || 0), 0);
        const arbAllScored = arbSubScores.every(u => u.score !== null && u.score !== undefined);
        if (arbAllScored && Math.abs(arbSubSum - arbFinalScore) > 0.01) {
            console.warn(`⚠️ [三评] 仲裁小题之和(${arbSubSum})与仲裁总分(${arbFinalScore})不一致，以小题之和为准`);
            arbFinalScore = arbSubSum;
        }
    }

    if (!scoped) arbParsed = applyStudentGradingEvidence(arbParsed, evidence, arbResult, arbFinalScore);
    if (!Number.isFinite(arbFinalScore)) throw withGradingModel(missingGradingScore(), arbitration);
    if (isAnswerStatusCheckEnabled(config) || evidence) {
        requireGradingEvidence(arbParsed, [arbFinalScore, ...(arbSubScores || []).map(unit => unit.score)], evidence ? undefined : config);
    }
    return {
        ...arbParsed,
        score: arbFinalScore,
        rawScore: arbFinalScore,
        subScores: arbSubScores,
        studentAnswer: arbParsed.studentAnswer || '未能识别',
        diligenceLevel: arbDiligenceLevel,
        diligenceReason: detailA?.diligenceReason || '',
        dualEval: {
            scoreA, scoreB, diff,
            result: 'arbitration', modelA, modelB, arbitrationModel: gradingModelIdentity(arbitration),
            arbScore: arbFinalScore,
            arbAnalysis: arbParsed._sections?.['仲裁分析'] || '',
            detailA: detailA?._sections || null,
            detailB: detailB?._sections || null,
            diligenceA: detailA?.diligenceLevel || 0,
            diligenceB: detailB?.diligenceLevel || 0
        }
    };
}
