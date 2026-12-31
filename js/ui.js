/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE } from './config.js';
import { handleImageUpload, handleFiles, clearAllPhotos } from './photos.js';
import { saveImage } from './capture.js';
import { isDemoMode } from './demo.js';
import { initAudio, toggleMusic } from './audio.js';

const SEEN_KEY = 'grand-luxury-tree:onboarded';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;

export function initUI() {
    statusEl = document.getElementById('status-info');
    debugEl = document.getElementById('debug-info');
    onboardingEl = document.getElementById('onboarding');

    // 手势模块每帧都会改 #status-info，上传结果得走独立 toast 才不会被覆盖
    const onPick = (e) => {
        const accepted = handleImageUpload(e);
        if (accepted > 0) showToast(`已放入 ${accepted} 张照片 · 握拳把它们封进胶囊`);
        else showToast('没选中图片 · 支持 jpg / png / webp 等格式');
    };
    document.getElementById('file-input').addEventListener('change', onPick);
    document.getElementById('folder-input').addEventListener('change', onPick);
    document.getElementById('save-btn').addEventListener('click', onSave);
    document.getElementById('clear-btn').addEventListener('click', onClear);
    document.getElementById('help-btn').addEventListener('click', () => toggleOnboarding(true));
    document.getElementById('onboarding-close').addEventListener('click', () => toggleOnboarding(false));

    initAudio(showToast);

    window.addEventListener('keydown', onKeyDown);
    setupDragDrop();

    // 照片没存住要当场说清楚，否则用户会以为「存好了」，下次打开发现没了
    window.addEventListener('photos-saved', (e) => {
        if (e.detail?.ok) return;
        showToast('照片没能存住 · 换普通浏览器（别用微信内置/无痕）再放一次');
    });

    if (!isDemoMode() && !hasSeenOnboarding()) toggleOnboarding(true);
}

/* ---------- 拖拽放入照片 ---------- */

/**
 * 直接把照片拖进窗口就封进胶囊 —— 比翻文件选择框快得多。
 * 拖拽期间给整个窗口加一圈高亮，否则用户不知道松手会发生什么。
 */
function setupDragDrop() {
    let depth = 0;

    window.addEventListener('dragenter', (e) => {
        e.preventDefault();
        depth++;
        document.body.classList.add('drag-active');
    });

    window.addEventListener('dragover', (e) => {
        // 不阻止默认行为的话，浏览器会直接打开这张图片，页面就跳走了
        e.preventDefault();
    });

    window.addEventListener('dragleave', (e) => {
        e.preventDefault();
        depth = Math.max(0, depth - 1);
        if (depth === 0) document.body.classList.remove('drag-active');
    });

    window.addEventListener('drop', (e) => {
        e.preventDefault();
        depth = 0;
        document.body.classList.remove('drag-active');

        const accepted = handleFiles(e.dataTransfer?.files);
        if (accepted > 0) showToast(`已放入 ${accepted} 张照片 · 握拳把它们封进胶囊`);
        else showToast('没识别到图片 · 支持 jpg / png / webp 等格式');
    });
}

/* ---------- 轻提示 ---------- */

let toastTimer = null;

/** 三秒自动消失的短提示，和摄像头状态条互不干扰。 */
export function showToast(text) {
    const el = document.getElementById('toast');
    if (!el) return;

    el.textContent = text;
    el.hidden = false;
    // 重新触发淡入动画
    el.classList.remove('toast-in');
    void el.offsetWidth;
    el.classList.add('toast-in');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        el.hidden = true;
    }, 3200);
}

/* ---------- 首次引导 ---------- */

function hasSeenOnboarding() {
    // 隐私模式下 localStorage 会直接抛异常，读不到就当没看过，无伤大雅
    try {
        return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
        return false;
    }
}

function toggleOnboarding(show) {
    if (!onboardingEl) return;
    onboardingEl.hidden = !show;

    if (show) return;
    try {
        localStorage.setItem(SEEN_KEY, '1');
    } catch {
        // 存不下就算了，下次再弹一遍也不是什么大问题
    }
}

/* ---------- 保存图片 ---------- */

async function onSave(e) {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const ok = await saveImage();
        btn.textContent = ok ? 'Saved' : 'Failed';
    } catch (err) {
        console.error('[tree] 保存图片失败', err);
        btn.textContent = 'Failed';
    }

    setTimeout(() => {
        btn.textContent = label;
        btn.disabled = false;
    }, 1600);
}

/* ---------- 清空照片 ---------- */

let clearArmed = false;
let clearTimer = null;

/** 清空是不可撤销的，所以要点两下：第一下只提示，第二下才真清。 */
function onClear() {
    if (!clearArmed) {
        clearArmed = true;
        showToast(`再点一次「清空照片」确认 · 会删除胶囊内全部照片`);
        clearTimeout(clearTimer);
        clearTimer = setTimeout(() => {
            clearArmed = false;
        }, 3600);
        return;
    }

    clearArmed = false;
    clearTimeout(clearTimer);
    clearAllPhotos();
    showToast('已清空胶囊里的照片');
}

/* ---------- 快捷键 ---------- */

function onKeyDown(e) {
    // 在输入框里打字时不触发快捷键
    if (e.target instanceof HTMLInputElement) return;
    // 放过一切组合键：Cmd/Ctrl+S 是「保存网页」，不该把树炸开；
    // Cmd+H 是 macOS 的隐藏窗口，Ctrl+D 是加书签，都不该被我们截胡。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 演示模式接管了形态切换，按键掺和进来只会打架
    if (isDemoMode()) return;

    if (e.key === 'Escape') {
        toggleOnboarding(false);
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'h':
            // 隐藏全部 UI，方便截图 / 录屏当壁纸
            document.body.classList.toggle('ui-hidden-all');
            break;
        case 'd':
            // 手势调试数值默认藏起来，需要调阈值时按 D 打开
            document.body.classList.toggle('debug-visible');
            break;
        case 't':
            STATE.mode = 'TREE';
            STATE.focusTarget = null;
            break;
        case 's':
            STATE.mode = 'SCATTER';
            STATE.focusTarget = null;
            break;
        case 'm':
            toggleMusic();
            break;
    }
}

/* ---------- 状态显示 ---------- */

/** 面向用户的一行提示。 */
export function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
}

/** 手势原始数值，只有按过 D 才可见。 */
export function setDebug(text) {
    if (debugEl) debugEl.textContent = text;
}

export function hideLoader() {
    const loader = document.getElementById('loader');
    if (!loader) return;
    loader.style.opacity = '0';
    setTimeout(() => loader.remove(), 800);
}
