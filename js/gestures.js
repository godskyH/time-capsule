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

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    try {
        // 1) 挑一个能通的 wasm 源（npmmirror 最快，本地兜底）
        let wasmBase = null;
        for (const base of WASM_MIRRORS) {
            if (await probeWasmBase(base)) {
                wasmBase = base;
                break;
            }
        }
        if (!wasmBase) throw new Error('没有可用的 wasm 源');

        setStatus('正在加载手势引擎…');
        const vision = await FilesetResolver.forVisionTasks(wasmBase);

        // 2) 带进度下载模型，再交给 MediaPipe
        const modelPath = await resolveModelPath();
        setStatus('正在初始化手势识别…');

        const options = {
            baseOptions: { modelAssetPath: modelPath },
            runningMode: 'VIDEO',
            numHands: 1,
        };

        // 先试 GPU：桌面端明显更流畅；部分机器/集显上 GPU 委托会直接抛错，退回 CPU
        try {
            handLandmarker = await HandLandmarker.createFromOptions(vision, {
                ...options,
                baseOptions: { ...options.baseOptions, delegate: 'GPU' },
            });
        } catch (gpuErr) {
            console.warn('[tree] GPU 委托不可用，改用 CPU', gpuErr);
            handLandmarker = await HandLandmarker.createFromOptions(vision, options);
        }
    } catch (err) {
        console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
        disableWebcamUI('手势模型加载失败 · 鼠标仍可操作');
        return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        disableWebcamUI('此浏览器不支持摄像头 · 鼠标仍可操作');
        return false;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        });
        video.srcObject = stream;
        video.addEventListener('loadeddata', predictWebcam, { once: true });
        setStatus('摄像头已开启，伸手试试');
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI('摄像头不可用 · 鼠标仍可操作');
        return false;
    }
}

function disableWebcamUI(message) {
    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    setStatus(message);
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
