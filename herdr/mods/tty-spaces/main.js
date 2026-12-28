import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, agents, terminals, run, openOverlay, exec, hc, appHome, readTextFile, theme, shared, setShared, watchFolder, window, layout, nextCommand } from "herdr";
import { originKey, groupProjects, machineOrder, spaceOn, projectDestination, rememberSelection, agentTone, agentCount, machineIcon, machineColor, canonicalName, liveSessions } from "./projects.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// A space follows its first terminal's live folder, or its initial folder.
function where(s, ps) {
  const tabs = new Set((s.tabs ?? []).map(t => t.id));
  return JSON.stringify([s.machine ?? null, ps.find(p => tabs.has(p.tab) && p.cwd)?.cwd || s.folder]);
}
const base = path => path.replace(/\/+$/, "").split("/").pop();
const FALLBACK = 60_000;
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const advance = (items, index, delta) => items[(index + delta + items.length) % items.length];

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.ready = {};
    this.at = {};
    this.watching = new Map();
    this.remote = [];
    this.localName = "local";
    this.hostname = "";
    this.catalogue = shared("sidebar.projects")?.machines ?? [];
    this.expanded = null;
    this.nav = { active: null, preferred: null, fallback: null, recent: Object.create(null) };
    this.refreshMachines(cx);
    cx.timer.every(15_000, cx => this.refreshMachines(cx));
    cx.timer.every(250, cx => this.checkNew(cx));
    this.checkNew(cx);
    cx.spawn(async cx => {
      try {
        const r = await exec("hostname", []);
        if (r.code === 0) this.hostname = r.stdout;
        this.localName = canonicalName(this.hostname, this.catalogue);
      } catch { /* Generic local icon while the host is unknown. */ }
      cx.notify();
    });
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "project-prev" || command === "project-next") this.cycle(false, command.endsWith("next") ? 1 : -1);
        if (command === "machine-prev" || command === "machine-next") this.cycle(true, command.endsWith("next") ? 1 : -1);
        cx.notify();
      }
    });
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const catalogue = JSON.parse(await readTextFile(`${appHome()}/machines.json`));
        if (!Array.isArray(catalogue)) throw new Error("expected a list of machines");
        this.catalogue = catalogue;
        this.localName = canonicalName(this.hostname, catalogue);
      } catch (error) { console.error(`Could not read machines.json: ${String(error)}`); }
      cx.notify();
    });
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.remote = (JSON.parse(r.stdout).machines ?? []).filter(m => !m.temporary);
      } catch { /* Keep known machines while discovery is unavailable. */ }
      cx.notify();
    });
  }

  checkNew(cx) {
    const now = Date.now(), sp = spaces(), ps = panes();
    const at = Object.fromEntries(sp.map(s => [s.id, where(s, ps)]));
    const keys = new Set(Object.values(at).filter(k => JSON.parse(k)[1]));
    const due = new Set([...keys].filter(k => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = Object.fromEntries(sp.flatMap(s => (s.tabs ?? []).map(t => [t.id, s.id])));
    const busy = {};
    for (const p of ps) {
      const id = spaceOf[p.tab];
      if (!p.terminal || !id) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (!this.busy[p.pane] || busy[p.pane]) continue;
      const k = at[id], repo = this.git[k]?.repo;
      if (keys.has(k)) due.add(k);
      if (repo) for (const other of keys) if (this.git[other]?.repo === repo) due.add(other);
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.active) for (const k of keys) {
      if ((this.git[k] || this.unsure.has(k)) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
    }
    if (due.size) this.refreshGit(due, cx);
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async cx => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        await Promise.all(keys.map(key => this.check(key, cx)));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    const git = (...args) => exec("git", args, { cwd, on });
    try {
      // Keep paths separate: a folder name can contain a newline.
      const [root, common] = await Promise.all([
        git("rev-parse", "--path-format=absolute", "--show-toplevel"),
        git("rev-parse", "--path-format=absolute", "--git-common-dir"),
      ]);
      if (root.code !== 0 || common.code !== 0) {
        if (/not a git repository/i.test(root.code !== 0 ? root.stderr : common.stderr)) this.git[key] = null;
        else this.unsure.add(key);
        this.git[key] ??= null;
        return;
      }
      const top = root.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts, origin] = await Promise.all([
        git("symbolic-ref", "-q", "--short", "HEAD"),
        git("rev-list", "--left-right", "--count", "HEAD...@{upstream}"),
        git("remote", "get-url", "origin"),
      ]);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      this.git[key] = {
        name: repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, ""),
        branch: branch.code === 0 ? branch.stdout.trim() : "(detached)", ahead, behind,
        origin: origin.code === 0 ? originKey(origin.stdout.trim()) : null,
        repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git`,
      };
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    let current = watchFolder(repo);
    this.watching.set(repo, current);
    cx.spawn(async cx => {
      try {
        while (this.watching.get(repo) === current) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          this.refreshGit(Object.keys(this.git).filter(k => this.git[k]?.repo === mine), cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch { if (this.watching.get(repo) === current) this.watching.delete(repo); }
    });
  }

  snapshot() {
    const ps = panes(), sp = spaces(), layouts = machines();
    const projects = groupProjects(sp.map(w => ({ w, g: this.git[where(w, ps)] })));
    const names = machineOrder([null, ...this.remote.map(m => m.name), ...sp.map(w => w.machine ?? null)], this.localName, this.catalogue);
    const online = names.filter(name => name === null || layouts.some(m => m.name === name && m.layout === "ready")
      && (!this.remote.some(m => m.name === name) || this.remote.some(m => m.name === name && m.state === "connected")));
    const project = projects.find(p => p.all.some(r => r.w.active));
    const row = project?.all.find(r => r.w.active);
    if (row) rememberSelection(this.nav, project, row);
    return { projects, names, online, project, row, sp, ps };
  }

  select(row, machineChoice = false) {
    if (!row) return;
    if (machineChoice) this.nav.preferred = row.w.machine ?? null;
    this.expanded = null;
    if (row.w.active) return;
    this.nav.fallback = machineChoice ? null : row.w.id;
    run("space.select", { id: row.w.id });
  }

  cycle(byMachine, delta) {
    const { projects, online, project, row } = this.snapshot();
    const group = project?.children.find(c => c.rows.includes(row)) ?? project;
    if (!byMachine) {
      const targets = projects.flatMap(p => [p, ...p.children]).flatMap(stop => {
        const dest = projectDestination(stop, this.nav.preferred, this.nav.recent, online);
        return dest ? [{ stop, dest }] : [];
      });
      const index = targets.findIndex(t => t.stop === group);
      this.select(advance(targets, index < 0 && delta < 0 ? 0 : index, delta)?.dest);
      return;
    }
    if (!group) return;
    const targets = online.flatMap(machine => spaceOn(group, machine, this.nav.recent) ?? []);
    if (targets.length < 2) return;
    const index = targets.findIndex(r => (r.w.machine ?? null) === (row.w.machine ?? null));
    this.select(advance(targets, index, delta), true);
  }

  menu(row) {
    if (row) openOverlay({ frame: "none", mod: "tty-menu", kind: "popup", width: 200, height: 260,
      props: { tab: "space", target: { id: row.w.id } } });
  }

  machineRow(group, { names, online }, sessions, t) {
    return h_flex().flex_wrap().gap(3).items_center().pl(group.children ? 24 : 44).pb(3).children(names.map(machine => {
      const [label, icon] = machineIcon(machine ?? this.localName, this.catalogue);
      const here = online.includes(machine);
      const choices = group.rows.filter(({ w }) => (w.machine ?? null) === machine);
      const live = sessions(choices);
      const state = this.remote.find(m => m.name === machine)?.state;
      const loading = !here && state === "connected" && machines().some(m => m.name === machine && m.layout === "loading");
      const note = `${label} · ${loading ? "loading" : !here ? (state === "needs_login" ? "needs login" : "offline") : `${choices.length} spaces · ${live.length} agents`}`;
      const key = JSON.stringify([group.key, machine]);
      const color = here && choices.length ? agentTone(live, t, "#ffffff") : t.dim;
      const button = h_flex().id(`machine-${key}`).relative().size(23).flex_none().items_center().justify_center()
        .text_color(color).cursor_pointer().hover(s => s.bg(t.hover)).tooltip(note).accessibility_label(note)
        .child(svg(icon).size(17).flex_none().text_color(color))
        .when(choices.some(({ w }) => w.active),
          el => el.child(div().absolute().left(0).right(0).top(0).bottom(0).border_1().border_color(t.accent)))
        .when(here && !choices.length, el => el.child(svg("mods/workspace-chrome/plus.svg").absolute().size(8).right(0).bottom(0).text_color(t.muted)))
        .when(!here && !loading, el => el.child(h_flex().absolute().top(0).left(0).size(23)
          .justify_center().items_center().text_size(20).child("╱")))
        .on_click((_e, cx) => {
          if (!here) {
            openOverlay({ mod: "tty-settings", props: { section: "machines" } });
          } else if (choices.length > 1) {
            this.expanded = this.expanded === key ? null : key;
            cx.notify();
          } else if (choices.length) {
            this.select(choices[0], true);
          } else {
            openOverlay({ mod: "source-picker", kind: "dialog", frame: "none", width: 620, height: 460,
              props: { browseMachine: machine ?? "", shellOnly: true } });
          }
        })
        .on_mouse_down("right", () => this.menu(spaceOn(group, machine, this.nav.recent)));
      return h_flex().gap(2).items_center().child(button).when(here && this.expanded === key, el => el.children(choices.map((row, index) =>
        h_flex().id(`machine-space-${row.w.id}`).size(20).items_center().justify_center().text_size(11)
          .when(row.w.active, option => option.bg(t.selected).border_1().border_color(t.accent)).text_color(t.foreground)
          .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(row.w.name).child(String(index + 1))
          .on_click(() => this.select(row, true)).on_mouse_down("right", () => this.menu(row)))));
    }));
  }

  row(group, view, sessions, t, collapsed, tree = "") {
    const active = group.rows.find(({ w }) => w.active);
    const childActive = collapsed && group.all?.some(({ w }) => w.active);
    const dest = projectDestination(group, this.nav.preferred, this.nav.recent, view.online);
    const first = group.rows[0] ?? group.all[0];
    const avatar = shared("space.colors")?.[first.w.id] ?? "ansi6";
    const fill = avatar.startsWith("#") ? avatar : MARK[avatar] ?? t[avatar];
    const live = sessions(group.rows);
    const info = (active ?? dest ?? group.rows[0])?.g;
    const marker = h_flex().size(18).flex_none().items_center().justify_center().bg(fill).font_bold().text_size(10.5)
      .text_color("#ffffff").child([...group.name][0]?.toUpperCase() ?? "?");
    const count = h_flex().id(`project-agents-${group.key}`).flex_none().gap(4).items_center().text_size(11)
      .text_color(t.muted).tooltip("Working, done, or needs attention / total live agents").child(agentCount(live))
      .when(!collapsed, el => el.child(h_flex().size(22).flex_none().items_center().justify_center()
        .child(svg("mods/tty-spaces/robot.svg").size(18))));
    const title = h_flex().id(`project-${group.key}`).min_w(0).h(26).items_center().gap(5)
      .when(Boolean(dest), el => el.hover(s => s.bg(t.hover)).cursor_pointer()).tooltip(group.name)
      .on_click(() => this.select(dest)).on_mouse_down("right", () => this.menu(active ?? dest ?? first))
      .when(collapsed, el => el.justify_center().child(marker).child(count))
      .when(!collapsed, el => el.px(4).child(tree ? h_flex().pl(8).gap(4).flex_none().items_center().text_color(t.muted)
        .child(div().child(tree)).child(svg("mods/workspace-chrome/branch.svg").size(15).flex_none()) : marker)
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(group.name))
        .when(Boolean(info?.ahead), el => el.child(div().text_size(10).text_color(t.ansi2).child(`↑${info.ahead}`)))
        .when(Boolean(info?.behind), el => el.child(div().text_size(10).text_color(t.ansi1).child(`↓${info.behind}`)))
        .child(count));
    return v_flex().flex_none().when(Boolean(active || childActive), el => el.bg(t.selected)).child(title)
      .when(!collapsed, el => el.child(this.machineRow(group, view, sessions, t)));
  }

  render() {
    const t = theme(), view = this.snapshot();
    const collapsed = (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
    const index = Object.fromEntries(view.projects.flatMap(p => [
      ...p.rows.map(({ w, g }) => [w.id, { key: p.key, name: p.name, directory: g?.name ?? (w.folder ? base(w.folder) : null),
        branch: g?.branch ?? null, machine: w.machine ?? null }]),
      ...p.children.flatMap(c => c.rows.map(({ w, g }) => [w.id, { key: p.key, name: p.name, directory: g.name, branch: g.branch,
        worktreeKey: c.key, worktreeName: c.name, machine: w.machine ?? null }])),
    ]));
    const sessions = liveSessions(agents(), terminals(), view.sp, view.ps);
    const loading = view.sp.some(w => {
      const key = where(w, view.ps);
      return view.online.includes(w.machine ?? null) && JSON.parse(key)[1] && !(key in this.git);
    });
    const sidebarProjects = { index, loading, localName: this.localName, machines: this.catalogue, order: view.names,
      machineIcons: Object.fromEntries(view.names.map(m => [m ?? "", machineIcon(m ?? this.localName, this.catalogue)])),
      machineColors: Object.fromEntries(view.names.map(m => [m ?? "", machineColor(m ?? this.localName, this.catalogue)])),
      sessions: sessions.map(({ space, status, address, subagent }) => ({ space, status, address, subagent })),
    };
    const version = JSON.stringify(sidebarProjects);
    if (this.projectVersion !== version) {
      this.projectVersion = version;
      setShared("sidebar.projects", sidebarProjects);
    }
    const bySpace = new Map();
    for (const agent of sessions) {
      if (!bySpace.has(agent.space)) bySpace.set(agent.space, []);
      bySpace.get(agent.space).push(agent);
    }
    const sessionsFor = rows => rows.flatMap(({ w }) => bySpace.get(w.id) ?? []);
    const palette = Object.keys(MARK), old = shared("space.colors") ?? {};
    const kept = Object.fromEntries(view.projects.flatMap(p => p.all).flatMap(({ w }) => old[w.id] ? [[w.id, old[w.id]]] : []));
    for (const p of view.projects) for (const { w } of p.all) {
      if (kept[w.id] || w.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[w.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
    }
    if (JSON.stringify(old) !== JSON.stringify(kept)) setShared("space.colors", kept);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, el => el.pl(0).pr(0).justify_center()).when(!collapsed, el => el.child("Spaces"))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new", { tab: "term1" })).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().mode("always")
        .children(view.projects.map((project, i) => v_flex().flex_none()
          .when(i > 0, el => el.mt(3).pt(3).border_t(1).border_color(t.border))
          .child(this.row(project, view, sessionsFor, t, collapsed))
          .when(!collapsed, el => el.children(project.children.map((child, i) =>
            this.row(child, view, sessionsFor, t, false, i === project.children.length - 1 ? "└─" : "├─")))))));
  }
}
