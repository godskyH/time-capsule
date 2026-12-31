# Time Capsule · 手势时间胶囊

用手势打开的 3D 玻璃时间胶囊：握拳把星屑聚成胶囊，张手散作星尘，捏合取出一张照片。
基于 Three.js 与 MediaPipe，纯前端、零构建，所有依赖（three.js / MediaPipe wasm / 手势模型）已本地化，断网也能跑。

## 使用

打开页面后允许摄像头即可用手势；没有摄像头也能用鼠标拖拽旋转、滚轮缩放。

- 放入照片：右上「放入照片 / 放入相册」，或直接把图片拖进窗口
- 固定照片：把图片放进 `images/`，再建 `images/manifest.json` 列出文件名
- 键位：`H` 隐藏界面 · `T` 聚成胶囊 · `S` 散作星尘 · `D` 手势调试 · `Esc` 关闭引导
- `?demo=1` 演示模式自动循环；`?quality=low|medium|high` 强制画质

## 来源与许可

改造自 [Timo8848/gesture-Christmas_tree-3d_with_photo](https://github.com/Timo8848/gesture-Christmas_tree-3d_with_photo)（MIT）。
视觉与文案由圣诞树主题改为「时间胶囊」，照片排布、玻璃壳、光环与星场为重写。
