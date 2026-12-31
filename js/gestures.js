/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { particleSystem } from './particle.js';
import { setStatus, setDebug } from './ui.js';

/**
 * 资源按「快 → 慢」排序，逐个探测，第一个通的就用。
 *
 * 起因：GitHub Pages 在国内只有 ~160 KB/s，8.7 MB 的 wasm 加 7.8 MB 模型要下两分钟，
 * 界面一直停在「正在加载手势模型…」，看起来就像卡死了。npmmirror 实测 4–7 MB/s，
 * 模型走 Google 存储约 780 KB/s，都比 Pages 快一个量级；本地 vendor 作为最后兜底。
 */
const WASM_MIRRORS = [
    'https://registry.npmmirror.com/@mediapipe/tasks-vision/0.10.3/files/wasm',
    'https://unpkg.com/@mediapipe/tasks-vision@0.10.3/wasm',
    './vendor/mediapipe/wasm',
];

const MODEL_MIRRORS = [
    'https://gcore.jsdelivr.net/gh/godskyH/time-capsule@main/vendor/models/hand_landmarker.task',
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
    './vendor/models/hand_landmarker.task',
];

/** 探测一个 wasm 目录是否可用（只发 HEAD，不下载正文） */
async function probeWasmBase(base) {
    try {
        const res = await fetch(`${base}/vision_wasm_internal.wasm`, {
            method: 'HEAD',
            signal: AbortSignal.timeout(4000),
        });
        return res.ok;
    } catch {
        return false;
    }
}

/**
 * 带进度地把模型读进内存，返回 blob URL 交给 MediaPipe。
 * 用 blob 而不是原地址，是为了避免「预取一遍、MediaPipe 再下一遍」。
 */
async function fetchWithProgress(url, label) {
    const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body) return url;

    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (total) setStatus(`${label} ${Math.min(99, Math.round((received / total) * 100))}%`);
    }

    return URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }));
}

/** 依次尝试各模型源，返回可用的模型地址（blob URL 优先） */
async function resolveModelPath() {
    for (let i = 0; i < MODEL_MIRRORS.length; i++) {
        const url = MODEL_MIRRORS[i];
        try {
            return await fetchWithProgress(url, '正在下载手势模型');
        } catch (err) {
            console.warn(`[tree] 模型源不可用：${url}`, err);
        }
    }
    throw new Error('所有模型源均失败');
}

const MODE_LABEL = {
    TREE: '握拳 · 聚成胶囊',
    SCATTER: '张开 · 星尘',
    FOCUS: '捏合 · 取照片',
};

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;
let cameraStream = null;
let retrying = false;

/**
 * 启用摄像头 + 手势。
 *
 * 顺序刻意反过来：先要摄像头、再下模型。
 * 旧版本是「模型下完才申请摄像头」，模型这十几 MB 一走，用户等一分钟只看到
 * 一块黑屏；现在摄像头几乎是立刻亮起来，模型在后台继续加载。
 *
 * @returns {Promise<boolean>} 手势是否成功启用
 */
export async function initGestures() {
    video = document.getElementById('webcam');
    clearRetryButton();

    // 第一优先：把摄像头画面点起来
    const camOk = await startCamera();
    if (!camOk) return false;
    setStatus('摄像头已开启 · 正在准备手势引擎…');

    // 第二优先：模型
    const modelOk = await ensureLandmarker();
    if (!modelOk) {
        showGestureHint('手势模型加载失败 · 鼠标仍可操作（可点「重试」）', true);
        return false;
    }

    setStatus('手势就绪 · 伸手试试');
    predictWebcam();
    return true;
}

/* ---------- 摄像头 ---------- */

/**
 * 开摄像头。先按「理想 640x480」申请，不行就退回最宽松的 video:true ——
 * 有些机器/驱动对分辨率或帧率的约束会直接拒绝，而宽松申请能开。
 */
async function openCamera() {
    try {
        return await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        });
    } catch (err) {
        if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') throw err;
        return navigator.mediaDevices.getUserMedia({ video: true });
    }
}

async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
        showGestureHint('此浏览器不支持摄像头 · 可用鼠标拖拽操作', true);
        return false;
    }
    if (!window.isSecureContext) {
        showGestureHint('摄像头需要 HTTPS（或 localhost）才能开启 · 当前页面不满足', true);
        return false;
    }

    setStatus('正在申请摄像头权限…');

    // 如果这台浏览器之前把这个站点设成「永久拒绝」，getUserMedia 会立刻抛错、
    // 而且不会再弹授权框。提前问一下权限状态，能给出更准确的指引。
    try {
        const perm = await navigator.permissions?.query({ name: 'camera' });
        if (perm?.state === 'denied') {
            showGestureHint('此站点被禁止用摄像头 · 地址栏图标里改成允许后刷新', true);
            return false;
        }
    } catch {
        // 部分浏览器不支持查询 camera 权限，忽略即可，继续正常申请
    }

    // 浏览器弹授权框后，用户不管它，这个 Promise 会一直挂着 —— 面板就永远
    // 停在「正在申请权限」，看起来像卡死。所以给个两段式提示：先提醒去点允许，
    // 再不济就给出可点的「重试」。
    const hints = [
        setTimeout(() => setStatus('等待摄像头授权 · 地址栏若有相机图标请点「允许」'), 6000),
        setTimeout(() => {
            showGestureHint('还没拿到摄像头 · 点地址栏相机图标允许，或点重试', true);
        }, 18000),
    ];

    try {
        cameraStream = await openCamera();
        video.srcObject = cameraStream;

        // 等第一帧真的解码出来，否则 MediaPipe 会在空画面上空转
        await new Promise((resolve) => {
            if (video.readyState >= 2) resolve();
            else video.addEventListener('loadeddata', resolve, { once: true });
        });

        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        const detail = await describeDevices();
        showGestureHint(cameraErrorMessage(err, detail), true);
        // 「被占用」这类问题的解法在页面之外：用户关掉微信/会议软件后回到这一页，
        // 顺手帮他再试一次，省得还要自己找「重试」按钮
        retryOnFocusOnce();
        return false;
    } finally {
        hints.forEach(clearTimeout);
    }
}

/** 页面重新获得焦点时自动重试一次（只挂一次，且 3 秒内不重复触发）。 */
function retryOnFocusOnce() {
    let lastAttempt = 0;

    const onFocus = () => {
        if (cameraStream || retrying) return;
        const now = Date.now();
        if (now - lastAttempt < 3000) return;
        lastAttempt = now;
        initGestures().catch(() => {});
    };

    window.addEventListener('focus', onFocus, { once: true });
}

/** 关掉页面时主动释放摄像头，否则旧标签页会一直占着设备，别处再开就是「被占用」。 */
function releaseCamera() {
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    if (video) video.srcObject = null;
}

window.addEventListener('pagehide', releaseCamera);

// 切到别的标签页时也把摄像头让出来：否则两个标签页互相抢，后开的那个一定报「被占用」。
// 回到这个页面时再悄悄接回来，用户不会察觉。
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        releaseCamera();
    } else if (!cameraStream) {
        startCamera();
    }
});

/**
 * 把 getUserMedia 的报错翻译成人话。
 * 这一步很重要：原始报错是 NotAllowedError 这种，用户看了不知道去哪点。
 */
/**
 * 浏览器自己能看到几个摄像头。
 *
 * 这个信息决定了排错方向：0 个 = 浏览器根本没拿到设备（驱动/安全软件拦住了
 * 浏览器进程）；1 个但打不开 = 设备被占或被拦截。
 */
async function describeDevices() {
    try {
        const list = await navigator.mediaDevices.enumerateDevices();
        const cams = list.filter((d) => d.kind === 'videoinput');
        if (!cams.length) return '浏览器没看到摄像头设备';
        const named = cams.map((c) => c.label).filter(Boolean);
        return `浏览器看到 ${cams.length} 个摄像头${named.length ? `（${named[0]}）` : '（名称未授权，属正常）'}`;
    } catch {
        return '无法枚举设备';
    }
}

function cameraErrorMessage(err, detail) {
    switch (err?.name) {
        case 'NotAllowedError':
        case 'PermissionDeniedError':
        case 'SecurityError':
            return '摄像头权限被拒绝 · 点地址栏相机图标允许后重试';
        case 'NotFoundError':
        case 'DevicesNotFoundError':
            return `没检测到摄像头 · ${detail}`;
        case 'NotReadableError':
        case 'TrackStartError':
            return `摄像头打不开 · ${detail} · 多半被占用或安全软件拦截，关掉后点重试`;
        case 'OverconstrainedError':
            return `摄像头不支持该分辨率 · ${detail} · 点重试`;
        default:
            return `摄像头打不开（${err?.name || '未知错误'}）· ${detail}`;
    }
}

/* ---------- 模型 ---------- */

/** 挑一个能通的 wasm 源：npmmirror 最快，unpkg 次之，本地兜底。 */
async function pickWasmBase() {
    for (const base of WASM_MIRRORS) {
        if (await probeWasmBase(base)) return base;
    }
    throw new Error('没有可用的 wasm 源');
}

/**
 * 加载并创建手势识别器。已创建过就直接返回，方便「重试」只重连摄像头。
 * @returns {Promise<boolean>}
 */
async function ensureLandmarker() {
    if (handLandmarker) return true;

    try {
        const vision = await FilesetResolver.forVisionTasks(await pickWasmBase());

        setStatus('正在准备手势模型…');
        const blobPath = await resolveModelPath();

        handLandmarker = await createLandmarker(vision, blobPath);
        return true;
    } catch (err) {
        console.warn('[tree] 手势模型首次创建失败，改用原始地址重试', err);
    }

    // 有些环境下 blob: URL 不被 MediaPipe 接受，退回直接用镜像地址
    try {
        const vision = await FilesetResolver.forVisionTasks(await pickWasmBase());
        for (const url of MODEL_MIRRORS) {
            try {
                handLandmarker = await createLandmarker(vision, url);
                return true;
            } catch (err) {
                console.warn(`[tree] 模型地址不可用：${url}`, err);
            }
        }
    } catch (err) {
        console.warn('[tree] 手势引擎初始化失败', err);
    }

    return false;
}

/** 先试 GPU（桌面更流畅），个别机器会直接抛错，退回 CPU。 */
async function createLandmarker(vision, modelAssetPath) {
    const options = { baseOptions: { modelAssetPath }, runningMode: 'VIDEO', numHands: 1 };

    try {
        return await HandLandmarker.createFromOptions(vision, {
            ...options,
            baseOptions: { modelAssetPath, delegate: 'GPU' },
        });
    } catch (gpuErr) {
        console.warn('[tree] GPU 委托不可用，改用 CPU', gpuErr);
        return HandLandmarker.createFromOptions(vision, options);
    }
}

/* ---------- 面板与重试 ---------- */

/**
 * 出问题时不要把整个摄像头面板藏起来。
 *
 * 藏起来的结果是：用户看不到任何解释，只会觉得「摄像头功能没了」，
 * 而且状态文字本身就在这个面板里 —— 一起被藏掉了。所以这里保留面板，
 * 只在里面写清楚原因，并给一个能真点到的「重试」。
 */
function showGestureHint(message, withRetry) {
    setStatus(message);
    if (!withRetry) return;

    const wrapper = document.getElementById('webcam-wrapper');
    if (!wrapper) return;

    let btn = document.getElementById('webcam-retry');
    if (!btn) {
        btn = document.createElement('button');
        btn.id = 'webcam-retry';
        btn.type = 'button';
        btn.textContent = '重试';
        btn.addEventListener('click', async () => {
            if (retrying) return;
            retrying = true;
            btn.disabled = true;
            btn.textContent = '重试中…';
            try {
                await initGestures();
            } finally {
                retrying = false;
            }
        });
        wrapper.appendChild(btn);
    }
}

function clearRetryButton() {
    const btn = document.getElementById('webcam-retry');
    if (btn) btn.remove();
}

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    try {
        processGestures(handLandmarker.detectForVideo(video, performance.now()));
    } catch (err) {
        // 偶发一帧失败无所谓，下一帧再来；连续失败才值得提醒
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        setStatus('未检测到手');
        setDebug('—');
        return;
    }

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9];   // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
    // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}`
    );

    const g = CONFIG.gestures;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (pinchRatio < g.pinchRatio) {
        if (STATE.mode !== 'FOCUS') {
            STATE.mode = 'FOCUS';
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            STATE.focusTarget = photos.length
                ? photos[Math.floor(Math.random() * photos.length)].mesh
                : null;
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
