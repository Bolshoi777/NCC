<p align="center">
  <img src="assets/ncc.png" width="380" alt="Nexus Command Center logo">
</p>

<h1 align="center">Nexus Command Center</h1>

<p align="center">A Kanban board for learning projects in LearnHarness.</p>

<p align="center">
  <a href="https://github.com/Bolshoi777/NCC/releases">Download</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#using-the-board">Using the board</a> ·
  <a href="#по-русски">По-русски</a>
</p>

## What you can do

- **Plan a learning project.** Set a goal, break it into tasks and milestones, and review changes before publishing a new plan.
- **Move cards freely.** Drag a card straight to any visible column, or use its **⋯** menu to pick a status. Manual moves are saved immediately.
- **Track your work.** Add checklists, deadlines, notes, and evidence. Switch between the board, list, timeline, and review views.
- **Work from a LearnHarness chat.** Give a saved Teaching or Practice session access to a project so its AI can create cards, move tasks, check off steps, and add notes.

The interface supports English and Russian. The board works independently of Nexus Skill Tree, and manual project management requires no AI model.

## Installation

1. Download **`nexus-command-center.zip`** from [GitHub Releases](https://github.com/Bolshoi777/NCC/releases). The package targets **LearnHarness 0.8.0** with **Plugin API 1**.
2. In LearnHarness, open **Settings → Community plugins** and locate the plugins folder.
3. Extract the ZIP into that folder. The resulting path should end in `nexus-command-center/dist/manifest.json`.
4. Refresh the plugin list, enable **Nexus Command Center**, and open it from the sidebar.

To update, close LearnHarness, replace the installed `nexus-command-center/dist` folder, keep the adjacent `data` folder, and reopen the app.

## Using the board

Create a project, approve its first plan, and add a task. On the board, drag the card directly to **In review** or **Completed** whenever you want. Click a card to open its checklist, evidence, linked sessions, or journal. **Filters → Additional statuses** reveals the remaining columns.

<p align="center">
  <img src="assets/screean.png" width="1000" alt="Nexus Command Center in LearnHarness showing a project dashboard and five Kanban columns">
</p>

### Working with AI

Open **AI board access**, select a saved session, and grant access. In that session, try asking: “Create a card called ‘Compare two sources’ and move it to Ready.” The model must support tool calls. For the model to mark a card **Completed**, review its evidence and grant one-time approval from the card. You can revoke the session’s access in the same project dialog.

## Build from source

With **Node.js 24**, run:

```sh
cd workspace/nexus-command-center
npm ci --ignore-scripts
npm run package
```

The build produces `dist/` in the plugin directory and `nexus-command-center.zip` at the repository root.

For `npm run typecheck`, download the official LearnHarness authoring bundle from **Settings → Community plugins → Download authoring skill**. Place its declarations so that `vendor/learnharness-authoring/learnharness-plugins/types/index.d.ts` exists at the repository root. You can then run the type check from `workspace/nexus-command-center`.

## По-русски

**Nexus Command Center** — доска для учебных проектов в LearnHarness. Скачайте ZIP из [релизов](https://github.com/Bolshoi777/NCC/releases), распакуйте в папку из **Settings → Community plugins** и включите плагин. Создайте проект и карточку, затем перетащите её в нужную колонку. Для работы модели выберите сохранённый чат через **Доступ ИИ к доске**.

---

**Author / Автор** · [Bolshoi777](https://github.com/Bolshoi777)
