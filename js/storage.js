/**
 * 本地持久化：放进来的照片和自定义背景音乐存在 IndexedDB 里，刷新后还在。
 *
 * 为什么不用 localStorage：图片转成 base64 后体积是原文件的 1.33 倍，
 * 而 localStorage 总配额通常只有 5 MB，两三张照片就顶满，还会把主线程卡住。
 * IndexedDB 存的是 Blob，原样落盘，几 MB 起步、上限也宽松得多。
 */

const DB_NAME = 'time-capsule';
const DB_VERSION = 1;
const PHOTO_STORE = 'photos';
const AUDIO_STORE = 'media';

let dbPromise = null;

function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve) => {
        if (!('indexedDB' in window)) {
            console.warn('[tree] 此环境不支持 IndexedDB，照片不会被保存');
            resolve(null);
            return;
        }

        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(PHOTO_STORE)) {
                db.createObjectStore(PHOTO_STORE, { keyPath: 'id', autoIncrement: true });
            }
            if (!db.objectStoreNames.contains(AUDIO_STORE)) {
                db.createObjectStore(AUDIO_STORE, { keyPath: 'id' });
            }
        };

        req.onsuccess = () => {
            resolve(req.result);
            // 申请「持久化」权限：默认情况下浏览器在存储紧张时可能把 IndexedDB
            // 清掉（Safari 长时间不访问也会清），申请成功后这块数据就不被自动回收。
            try {
                navigator.storage?.persist?.().catch(() => {});
            } catch {
                // 老浏览器没有 storage.persist，忽略
            }
        };
        // 隐私模式 / 配额受限会走到这里，降级成「不保存」而不是让整个页面报错
        req.onerror = () => {
            console.warn('[tree] IndexedDB 打开失败，本次会话的照片不会被保存', req.error);
            resolve(null);
        };
    });

    return dbPromise;
}

function tx(db, store, mode) {
    return db.transaction(store, mode).objectStore(store);
}

/* ---------- 照片 ---------- */

/** 把刚加入场景的照片存下来；存不下就只告警，绝不影响正在看的画面。 */
export async function savePhotoFiles(files) {
    const db = await openDB();
    if (!db || !files?.length) return false;

    try {
        const store = tx(db, PHOTO_STORE, 'readwrite');
        files.forEach((file) => {
            store.add({ name: file.name, type: file.type, blob: file, savedAt: Date.now() });
        });
        return true;
    } catch (err) {
        console.warn('[tree] 照片保存失败（可能超出配额）', err);
        return false;
    }
}

/** 读回已保存的照片，按存入顺序返回 Blob 数组。 */
export async function loadPhotoRecords() {
    const db = await openDB();
    if (!db) return [];

    return new Promise((resolve) => {
        try {
            const store = tx(db, PHOTO_STORE, 'readonly');
            const req = store.getAll();
            req.onsuccess = () => {
                const rows = (req.result || []).sort((a, b) => a.id - b.id);
                resolve(rows.filter((r) => r.blob instanceof Blob));
            };
            req.onerror = () => resolve([]);
        } catch {
            resolve([]);
        }
    });
}

export async function clearPhotoRecords() {
    const db = await openDB();
    if (!db) return;

    try {
        tx(db, PHOTO_STORE, 'readwrite').clear();
    } catch (err) {
        console.warn('[tree] 清空已保存照片失败', err);
    }
}

/* ---------- 背景音乐 ---------- */

/** 用户自己选的那首歌。key 固定为 'bgm'，只留一首。 */
export async function saveAudioFile(file) {
    const db = await openDB();
    if (!db) return false;

    try {
        tx(db, AUDIO_STORE, 'readwrite').put({
            id: 'bgm',
            name: file.name,
            type: file.type,
            blob: file,
            savedAt: Date.now(),
        });
        return true;
    } catch (err) {
        console.warn('[tree] 音乐保存失败', err);
        return false;
    }
}

export async function loadAudioRecord() {
    const db = await openDB();
    if (!db) return null;

    return new Promise((resolve) => {
        try {
            const req = tx(db, AUDIO_STORE, 'readonly').get('bgm');
            req.onsuccess = () => {
                const row = req.result;
                resolve(row && row.blob instanceof Blob ? row : null);
            };
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}
