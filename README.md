# LazyMenu 懒人食谱

每天自动排早中晚菜单，周末出下周采购清单，记录实际吃了什么并提醒重复。目前是纯前端原型，数据存在浏览器 localStorage。

## 运行原型

```bash
npm install
npm run prototype        # http://127.0.0.1:5178/
```

也可以直接双击 `prototype/index.html` 打开。地址后加 `?today=2026-12-21` 可以模拟某一天。

## 目录

- `prototype/`：原型页面。`app.js` 是排菜、采购清单、记录等逻辑；`rules.js` 是排菜和采购规则（每餐默认人数、不吃的类别、节日餐、季节偏好、调料归类等），调规则改这个文件。
- `data/recipes.json`：从 HowToCook 导入的菜谱（`prototype/data/recipes.js` 是同一份数据，给页面直接加载）。
- `scripts/import-howtocook.mjs`：重新导入菜谱，`npm run import:recipes -- <commit>`，固定到某个 commit。
- `scripts/serve-prototype.mjs`：本地预览服务，只监听 127.0.0.1。

## 数据来源

- 菜谱：[HowToCook](https://github.com/Anduin2017/HowToCook)（Unlicense），固定 commit `58c1b9a`。
- 农历、节气、节日、法定假日：[lunar-javascript](https://github.com/6tail/lunar-javascript)（MIT，`prototype/vendor/`）。
- 每周食材种类目标：《中国居民膳食指南（2022）》。
