//! Settings uses the same saved documents and sync engine as the editor host.
use super::*;

pub const SECTIONS: [&str; 8] = [
    "Appearance",
    "Editor",
    "Files",
    "Sync",
    "Shortcuts",
    "Model",
    "Features",
    "Updates",
];
const DETAILS: [&str; 8] = [
    "Light, dark, or your system appearance.",
    "Markdown marks and the way you write.",
    "Autosaving, local files, and archived drafts.",
    "Your workspace, connection, and sync status.",
    "A key-by-key guide to getting around Draft.",
    "Your writing and coding models.",
    "Make Draft work your way.",
    "Prepared changes, releases, and rollback.",
];

#[derive(Clone, Default, Deserialize)]
pub struct SyncStatus {
    pub state: String,
    pub message: Option<String>,
    workspace: Option<String>,
    identity: Option<String>,
    folder: Option<String>,
    pending: Option<u64>,
    #[serde(rename = "lastSynced")]
    last_synced: Option<String>,
    local: Option<String>,
}
impl SyncStatus {
    pub fn needs_attention(&self) -> bool {
        matches!(self.state.as_str(), "error" | "needs-credentials")
            || (self.state == "synced" && self.message.is_some())
    }
}
/// What Settings shows under its search bar when nothing is typed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum View {
    /// Recent and suggested settings, and a way into all of them.
    #[default]
    Home,
    /// Every page, one after another.
    All,
    /// One page, opened from a link such as the sync cloud.
    Section,
}
pub struct Preferences {
    pub section: usize,
    pub view: View,
    /// Settings changed or opened lately, newest first.
    pub recent: Vec<&'static str>,
    pub status: SyncStatus,
    pub issue: Option<String>,
    pub busy: bool,
    setup_copied: bool,
    workspaces: Vec<Value>,
    pub(super) folder: TextEdit,
    /// What someone typed in the settings search. Non-empty shows results instead of a section.
    pub query: TextEdit,
    jobs: Option<mpsc::Sender<Request>>,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            section: 0,
            view: View::Home,
            recent: vec![],
            status: SyncStatus {
                state: "off".into(),
                ..Default::default()
            },
            issue: None,
            busy: false,
            setup_copied: false,
            workspaces: vec![],
            folder: TextEdit::new("/workspace/Draft"),
            query: TextEdit::default(),
            jobs: None,
        }
    }
}
impl Preferences {
    pub fn cycle(&mut self, reverse: bool) {
        let section = if self.view == View::Section {
            (self.section + if reverse { SECTIONS.len() - 1 } else { 1 }) % SECTIONS.len()
        } else {
            self.section
        };
        self.open(section);
    }
    /// Show one page by itself.
    pub fn open(&mut self, section: usize) {
        self.query = TextEdit::default();
        self.section = section.min(SECTIONS.len() - 1);
        self.view = View::Section;
    }
    /// Arrive at Settings: an empty search, ready to type into.
    pub fn arrive(&mut self) {
        self.view = View::Home;
        self.query = TextEdit::default();
        self.query.focused = true;
    }
    /// Whether a page's controls are on screen.
    pub fn shows(&self, section: usize) -> bool {
        !self.searching()
            && match self.view {
                View::Home => false,
                View::All => true,
                View::Section => self.section == section,
            }
    }
    /// Keep a setting near the top of Settings for next time.
    pub fn remember(&mut self, key: &str) {
        if let Some(entry) = finder::ENTRIES.iter().find(|e| e.key == key) {
            self.recent.retain(|k| *k != entry.key);
            self.recent.insert(0, entry.key);
            self.recent.truncate(4);
        }
    }
    /// Names what's showing, so each view keeps its own scroll position.
    pub fn place(&self) -> String {
        if self.searching() {
            return "search".into();
        }
        match self.view {
            View::Home => "home".into(),
            View::All => "all".into(),
            View::Section => self.section.to_string(),
        }
    }
    pub fn needs_attention(&self) -> bool {
        self.status.needs_attention() || self.issue.is_some()
    }
    pub fn searching(&self) -> bool {
        !self.query.text.trim().is_empty()
    }
    fn request(&mut self, path: &str, body: Value) {
        if self.busy {
            return;
        }
        if let Some(jobs) = &self.jobs {
            self.busy = jobs
                .send(Request {
                    path: path.into(),
                    body,
                })
                .is_ok();
            self.issue = None;
        }
    }
}
struct Request {
    path: String,
    body: Value,
}
pub struct Update {
    result: Result<SyncStatus, String>,
    workspaces: Vec<Value>,
    completed: bool,
}

pub fn setup(s: &mut State, replies: mpsc::Sender<Reply>, waker: Waker) {
    let (jobs, receive) = mpsc::channel::<Request>();
    s.settings.jobs = Some(jobs);
    let mut host = s.host.clone();
    // Separate from the save queue: an unavailable sync service never delays typing or saving.
    host.agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    std::thread::spawn(move || {
        let mut workspaces = vec![];
        let mut previous = String::new();
        loop {
            let result: Result<Value, String> = host.get("/sync");
            let result = result.and_then(|value| {
                if let Some(error) = value["error"].as_str() {
                    return Err(error.into());
                }
                serde_json::from_value::<SyncStatus>(value).map_err(|e| e.to_string())
            });
            if let Ok(status) = &result {
                if status.state == "choose-workspace" && previous != status.state {
                    match host.get::<Value>("/sync/workspaces") {
                        Ok(Value::Array(list)) => workspaces = list,
                        Ok(value) => {
                            let _ = replies.send(Reply::Sync(Update {
                                result: Err(value["error"]
                                    .as_str()
                                    .unwrap_or("Could not load workspaces")
                                    .into()),
                                workspaces: vec![],
                                completed: false,
                            }));
                        }
                        Err(_) => workspaces.clear(),
                    }
                }
                previous = status.state.clone();
            }
            if replies
                .send(Reply::Sync(Update {
                    result,
                    workspaces: workspaces.clone(),
                    completed: false,
                }))
                .is_err()
            {
                break;
            }
            waker();
            match receive.recv_timeout(Duration::from_millis(1500)) {
                Ok(request) => {
                    let response: Result<Value, String> = host.post(&request.path, &request.body);
                    let result = response.and_then(|value| match value["error"].as_str() {
                        Some(error) => Err(error.to_owned()),
                        None => serde_json::from_value(value).map_err(|e| e.to_string()),
                    });
                    if replies
                        .send(Reply::Sync(Update {
                            result,
                            workspaces: workspaces.clone(),
                            completed: true,
                        }))
                        .is_err()
                    {
                        break;
                    }
                    waker();
                    // Re-fetch both status and workspace choices after every explicit action.
                    previous.clear();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}
pub fn receive(s: &mut State, update: Update) {
    if update.completed {
        s.settings.busy = false;
    }
    match update.result {
        Ok(status) => {
            if (update.completed || matches!(status.state.as_str(), "off" | "synced"))
                && !status.needs_attention()
            {
                s.settings.issue = None;
            }
            if s.settings.status.folder != status.folder
                && let Some(folder) = &status.folder
            {
                s.settings.folder = TextEdit::new(folder);
            }
            s.settings.status = status;
        }
        Err(error) => s.settings.issue = Some(error),
    }
    s.settings.workspaces = update.workspaces;
}
pub fn open_sync(s: &mut State) {
    s.preferences = true;
    s.settings.open(3);
    s.context = None;
    s.item_menu = None;
}
pub fn open_updates(s: &mut State) {
    s.preferences = true;
    s.settings.open(7);
    s.context = None;
    s.item_menu = None;
}
pub fn copy(label: impl Into<String>, p: design::Palette) -> El {
    text(label.into())
        .w_full()
        .font(TextStyle {
            line_height: 23.0,
            ..TextStyle::new(14.0, 400.0)
        })
        .color(p.muted)
}
pub fn button(
    key: &str,
    label: &str,
    p: design::Palette,
    action: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    ui::menu_item(key, label, p, action).w_full().h(38.0)
}
/// Every Settings page, and search, lines up to this width.
pub const WIDTH: f32 = 960.0;

/// A button that looks like one: a small glass pill sized to its label.
pub fn action(
    key: &str,
    label: &str,
    dark: bool,
    p: design::Palette,
    f: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    // The outer row keeps the button its own size inside any column.
    row().child(design::glass_surface(
        row()
            .key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .h(30.0)
            .min_h(30.0)
            .px(14.0)
            .radius(9.0)
            .continuous_corners()
            .center_y()
            .hover(p.selected)
            .child(
                text(label.to_string())
                    .font(TextStyle::new(13.0, 500.0))
                    .color(p.text),
            )
            .on_press_tx(f),
        dark,
    ))
}

/// An on/off switch that shows which way it is set.
pub fn switch(
    key: &str,
    label: &str,
    on: bool,
    dark: bool,
    p: design::Palette,
    f: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    el().key(key)
        .role("button")
        .label(format!("{label}, {}", if on { "on" } else { "off" }))
        .focusable(true)
        .size(38.0, 22.0)
        .radius(11.0)
        .fill(if on {
            p.stage(dark, "Ready")
        } else {
            p.text.alpha(0.16)
        })
        .child(
            el().absolute(if on { 18.0 } else { 2.0 }, 2.0)
                .size(18.0, 18.0)
                .radius(9.0)
                .fill(Color::WHITE)
                .shadow(1.0, 3.0, Color::BLACK.alpha(0.25)),
        )
        .on_press_tx(f)
}

/// A setting's name and what it does, with its control on the right.
pub fn setting_row(title: &str, detail: impl Into<String>, control: El, p: design::Palette) -> El {
    row()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(16.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(
                    text(title.to_string())
                        .w_full()
                        .wrap()
                        .font(TextStyle::new(14.0, 550.0))
                        .color(p.text),
                )
                .child(
                    text(detail.into())
                        .w_full()
                        .wrap()
                        .font(TextStyle {
                            line_height: 18.0,
                            ..TextStyle::new(12.5, 400.0)
                        })
                        .color(p.muted),
                ),
        )
        .child(control)
}

/// Settings that belong together, in one card with hairlines between them.
pub fn group(rows: impl IntoIterator<Item = El>, p: design::Palette) -> El {
    let mut card = col()
        .w_full()
        .radius(12.0)
        .continuous_corners()
        .fill(p.glass);
    for (i, item) in rows.into_iter().enumerate() {
        if i > 0 {
            card = card.child(
                row()
                    .w_full()
                    .px(16.0)
                    .child(el().h(1.0).grow(1.0).fill(p.line)),
            );
        }
        card = card.child(item);
    }
    card
}

/// A small label over a group.
pub fn heading(label: &str, p: design::Palette) -> El {
    text(label.to_string())
        .px(4.0)
        .font(TextStyle::new(13.0, 600.0))
        .color(p.muted)
}

/// A setting that fits on one row, or None for the ones that fill a page.
pub fn setting(s: &State, key: &str, dark: bool, p: design::Palette) -> Option<El> {
    Some(match key {
        "markdown-marks" => setting_row(
            "Show Markdown marks",
            "Formatting always stays in your files. Show the marks while you write, or keep them out of the way.",
            switch(
                "source",
                "Show Markdown marks",
                s.source,
                dark,
                p,
                |s, _| {
                    s.set_source(!s.source);
                    s.settings.remember("markdown-marks");
                },
            ),
            p,
        ),
        "automatic-titles" => setting_row(
            "Automatic titles and summaries",
            "When you pause, the model you choose reads the draft and suggests a title and summary.",
            switch(
                "writing-assistance",
                "Automatic titles and summaries",
                s.writing.enabled,
                dark,
                p,
                |s, _| {
                    s.writing.enabled = !s.writing.enabled;
                    s.settings.remember("automatic-titles");
                },
            ),
            p,
        ),
        "files" => {
            let folder = std::env::var("DRAFT_RUNE_DATA_ROOT").unwrap_or_default();
            let folder = PathBuf::from(folder).join("Drafts").display().to_string();
            setting_row(
                "Drafts folder",
                format!(
                    "Drafts save as you type, as Markdown files in {}",
                    home_relative(&folder)
                ),
                action("reload", "Reload files", dark, p, |s, _| {
                    s.settings.remember("files");
                    s.preferences = false;
                    s.reload(false);
                }),
                p,
            )
        }
        "menu-bar" => {
            let on = s.services.desktop["menuBarIcon"].as_bool().unwrap_or(true);
            setting_row(
                "Menu bar icon",
                "Keep Draft one click away in the menu bar or tray.",
                switch("desktop-tray", "Menu bar icon", on, dark, p, move |s, _| {
                    s.settings.remember("menu-bar");
                    services::request(s, "/desktop/preferences", Some(json!({"menuBarIcon":!on})))
                }),
                p,
            )
        }
        "open-at-login" => {
            let on = s.services.desktop["openAtLogin"].as_bool().unwrap_or(false);
            setting_row(
                "Open at login",
                "Start Draft when you sign in to this computer.",
                switch(
                    "desktop-login",
                    "Open at login",
                    on,
                    dark,
                    p,
                    move |s, _| {
                        s.settings.remember("open-at-login");
                        services::request(
                            s,
                            "/desktop/preferences",
                            Some(json!({"openAtLogin":!on})),
                        )
                    },
                ),
                p,
            )
        }
        "restore" => setting_row(
            "Archived drafts",
            match s.archived {
                0 => "Nothing is archived.".to_string(),
                1 => "1 archived draft. Bring it back any time.".to_string(),
                n => format!("{n} archived drafts. Bring back the last one you archived."),
            },
            if s.archived > 0 {
                action("restore", "Restore last archived draft", dark, p, |s, _| {
                    s.settings.remember("restore");
                    s.preferences = false;
                    s.reload(false);
                    if !s.docs.iter().any(|d| d.pending_action)
                        && let Some(jobs) = &s.jobs
                    {
                        let _ = jobs.send(Job::Restore(s.generation));
                    }
                })
            } else {
                el()
            },
            p,
        ),
        _ => return None,
    })
}

/// One setting's controls. Its page and search show the very same ones.
pub fn controls(
    s: &State,
    key: &str,
    cx: &Cx<State>,
    width: f32,
    dark: bool,
    p: design::Palette,
) -> El {
    if let Some(row) = setting(s, key, dark, p) {
        return group([row], p);
    }
    let c = col().w_full().gap(14.0);
    match key {
        "appearance" => c.child(appearance::choices(s, cx, width, dark, p)),
        "sync" => c.child(sync(s, dark, p)),
        "shortcuts" => {
            let c = c.child(shortcut_help::grid(cx, width, dark, p));
            match &s.keyboard.shortcut_error {
                Some(error) => c.child(copy(error, p)),
                None => c,
            }
        }
        "model" => services::models(s, dark, p, col().w_full().gap(12.0)),
        "updates" => services::updates(s, dark, p, col().w_full().gap(12.0)),
        _ => c,
    }
}
/// How sync is doing, said plainly: a colored status, what it means, and where drafts live.
fn sync(s: &State, dark: bool, p: design::Palette) -> El {
    let status = &s.settings.status;
    let issue = s.settings.issue.as_deref().or(status.message.as_deref());
    let last = status
        .last_synced
        .as_deref()
        .map(|when| format!(" Last synced {when}."))
        .unwrap_or_default();
    let safe = "Your drafts are safe on this computer, and changes will sync once this is fixed.";
    let (color, headline, detail) = match status.state.as_str() {
        "off" => (
            p.muted,
            "Sync is off".to_string(),
            "Your drafts are saved only on this computer. Sign in to Zo to back them up and open them on your other devices.".to_string(),
        ),
        "signing-in" => (
            p.stage(dark, "Drafting"),
            "Finish signing in".into(),
            "Zo opened in your browser. Choose the Draft service account to use its folder permissions, then approve.".into(),
        ),
        "choose-workspace" => (
            p.stage(dark, "Drafting"),
            "Choose a workspace".into(),
            "Pick the Zo workspace these drafts sync to.".into(),
        ),
        "choose-folder" => (
            p.stage(dark, "Drafting"),
            "Choose a folder".into(),
            "Pick the folder in Zo these drafts sync to.".into(),
        ),
        "waiting" | "syncing" => (
            p.stage(dark, "Drafting"),
            "Syncing…".into(),
            match status.pending {
                Some(1) => format!("Sending 1 change to Zo.{last}"),
                Some(n) => format!("Sending {n} changes to Zo.{last}"),
                None => format!("Checking Zo for changes.{last}"),
            },
        ),
        "synced" if issue.is_none() => (
            p.stage(dark, "Ready"),
            "Sync is on".into(),
            format!("Everything is up to date.{last}"),
        ),
        "needs-credentials" => (
            design::caution(dark),
            "Reconnect to keep syncing".into(),
            format!(
                "{} {safe}",
                issue.unwrap_or("Your Zo sign-in ended.")
            ),
        ),
        _ => (
            design::caution(dark),
            "Sync needs attention".into(),
            format!(
                "{} {safe}",
                issue.unwrap_or("Draft couldn’t reach Zo.")
            ),
        ),
    };
    // The one thing to do next sits beside the status.
    let primary = match status.state.as_str() {
        "off" => Some(action("sync-sign-in", "Sign in to Zo", dark, p, |s, _| {
            s.settings.request("/sync/sign-in", json!({}))
        })),
        "needs-credentials" => Some(action(
            "sync-sign-in",
            "Reconnect to Zo",
            dark,
            p,
            |s, _| s.settings.request("/sync/sign-in", json!({})),
        )),
        "choose-workspace" | "choose-folder" | "signing-in" => None,
        state => Some(action(
            "sync-retry",
            if state == "synced" && issue.is_none() {
                "Sync now"
            } else {
                "Try syncing again"
            },
            dark,
            p,
            |s, _| s.settings.request("/sync/now", json!({})),
        )),
    };
    let summary = col()
        .key("sync-status")
        .role("status")
        .label(format!("{}. {detail}", headline.trim_end_matches('…')))
        .grow(1.0)
        .min_w(0.0)
        .gap(6.0)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(el().size(10.0, 10.0).radius(5.0).fill(color))
                .child(
                    text(headline)
                        .font(TextStyle::new(17.0, 600.0))
                        .color(p.text),
                ),
        )
        .child(copy(detail, p).wrap());
    let summary = row()
        .w_full()
        .padding(16.0)
        .gap(16.0)
        .center_y()
        .radius(12.0)
        .fill(p.glass)
        .child(summary)
        .children(primary);
    let mut body = col().w_full().gap(12.0).child(summary);

    // Where the writing is, on both ends.
    let place = |label: &str, value: String| {
        row()
            .w_full()
            .gap(12.0)
            .child(
                text(label.to_string())
                    .w(130.0)
                    .font(TextStyle::new(13.0, 500.0))
                    .color(p.muted),
            )
            .child(
                text(value)
                    .grow(1.0)
                    .min_w(0.0)
                    .wrap()
                    .font(TextStyle::new(14.0, 400.0))
                    .color(p.text),
            )
    };
    let count = s.docs.len();
    let mut places = col()
        .key("sync-places")
        .w_full()
        .padding(16.0)
        .radius(12.0)
        .fill(p.glass)
        .gap(10.0)
        .child(
            text("Where your drafts are")
                .font(TextStyle::new(15.0, 600.0))
                .color(p.text),
        )
        .child(place(
            "This computer",
            match &status.local {
                Some(local) => format!(
                    "{} {} in {}",
                    count,
                    if count == 1 { "draft" } else { "drafts" },
                    home_relative(local)
                ),
                None => format!("{count} {}", if count == 1 { "draft" } else { "drafts" }),
            },
        ));
    if status.state != "off" {
        let zo = match (&status.workspace, &status.folder) {
            (Some(workspace), Some(folder)) => format!("{folder} in the {workspace} workspace"),
            (Some(workspace), None) => format!("{workspace} workspace, no folder chosen yet"),
            (None, Some(folder)) => folder.clone(),
            (None, None) => "Not chosen yet".into(),
        };
        places = places.child(place("Zo", zo));
        if let Some(identity) = &status.identity {
            places = places.child(place("Connected as", identity.clone()));
        }
    }
    body = body.child(places);

    match status.state.as_str() {
        "choose-workspace" => {
            for workspace in &s.settings.workspaces {
                let id = workspace["workspace_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let name = workspace["name"].as_str().unwrap_or("Workspace");
                let account = if workspace["subject"]["type"] == "service_account" {
                    "service account"
                } else {
                    "personal account"
                };
                let label = format!("{name} ({account})");
                body = body.child(action(
                    &format!("workspace-{id}"),
                    &label,
                    dark,
                    p,
                    move |s, _| s.settings.request("/sync/workspace", json!({"id":id})),
                ));
            }
            if s.settings.workspaces.is_empty() {
                body = body.child(copy(
                    "No workspaces are available. Sign in again to approve a workspace.",
                    p,
                ));
            }
        }
        "choose-folder" => {
            body = body
                .child(text_input(&s.settings.folder, TextStyle::new(14.0, 400.0))
                    .key("sync-folder").role("textbox").label("Zo folder path").w_full().h(38.0).padding(8.0).radius(8.0).fill(p.glass).color(p.text)
                    .caret(s.caret.color(p.text), p.text.alpha(0.2))
                    .on_selection_change(|s: &mut State, _, _| s.caret.restart())
                    .on_edit(|s: &mut State| &mut s.settings.folder))
                .child(copy("Drafts already in this folder will be downloaded. Drafts on this computer will be uploaded.", p))
                .child(action("sync-choose-folder", "Use this folder", dark, p, |s, _| s.settings.request("/sync/folder", json!({"path":s.settings.folder.text}))));
        }
        _ => {}
    }
    if matches!(status.state.as_str(), "off" | "needs-credentials" | "error") {
        body = body.child(group(
            [setting_row(
                "First time connecting?",
                "Give the setup prompt to an agent in your Zo workspace, then sign in as the Draft service account.",
                action(
                    "sync-copy-setup",
                    if s.settings.setup_copied { "Setup prompt copied" } else { "Copy setup prompt" },
                    dark,
                    p,
                    |s, tx| {
                        tx.copy(include_str!("../../../src/zo-setup.txt").trim());
                        s.settings.setup_copied = true;
                    },
                ),
                p,
            )],
            p,
        ));
    }
    if status.state != "off" {
        body = body.child(group(
            [setting_row(
                "Stop syncing",
                "Your drafts stay on this computer. Zo keeps the copies it already has.",
                action("sync-disconnect", "Stop syncing", dark, p, |s, _| {
                    s.settings.request("/sync/disconnect", json!({}))
                }),
                p,
            )],
            p,
        ));
    }
    if s.settings.busy {
        body = body.inert().child(copy("Working…", p));
    }
    body
}
/// "~/Library/…" reads better than the full home folder path.
fn home_relative(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() && path.starts_with(&home) => {
            format!("~{}", &path[home.len()..])
        }
        _ => path.to_string(),
    }
}
/// The top bar: Settings needs no tab to say where you are, so its search sits there instead.
fn top_bar(s: &State, left: f32, width: f32, dark: bool, p: design::Palette) -> El {
    row()
        .key("settings-header")
        .role("search")
        .label("Settings")
        .w_full()
        .h(40.0)
        .absolute(0.0, 0.0)
        .window_drag()
        .child(
            row()
                .key("settings-header-tabs")
                .absolute(left, 6.0)
                .h(28.0)
                .child(search_field(s, width, dark, p)),
        )
}
/// The search is a comfortable width for a sentence, not the whole window.
const SEARCH: f32 = 420.0;
fn page_title(label: &str, p: design::Palette) -> El {
    text(label)
        .w_full()
        .wrap()
        .font(TextStyle {
            line_height: 32.3,
            ..TextStyle::new(25.5, 700.0)
        })
        .color(p.text)
}
/// Settings is driven by its search: find a setting, or ask Draft to build one.
fn search_field(s: &State, width: f32, dark: bool, p: design::Palette) -> El {
    ui::search_field(
        s,
        "settings-search",
        &s.settings.query,
        "Search settings or ask for anything",
        width,
        dark,
        p,
        |s| &mut s.settings.query,
    )
}
/// What a page is for, said under its title.
fn intro(section: usize) -> Option<&'static str> {
    match section {
        0 => Some("Choose your light, or let Draft follow your device."),
        1 => Some("How your writing looks while you write."),
        2 => Some("Your drafts are plain Markdown files on this computer."),
        4 => Some("Press the keys together. “or” separates alternatives."),
        _ => services::intro(section),
    }
}
/// A page's controls, without its title.
fn section_body(
    s: &State,
    section: usize,
    all: bool,
    cx: &Cx<State>,
    width: f32,
    dark: bool,
    p: design::Palette,
) -> El {
    match section {
        0 => controls(s, "appearance", cx, width, dark, p),
        1 => group(
            ["markdown-marks", "automatic-titles"].map(|key| setting(s, key, dark, p).unwrap()),
            p,
        ),
        2 => {
            let mut body = col()
                .w_full()
                .gap(20.0)
                .child(
                    col()
                        .w_full()
                        .gap(8.0)
                        .child(heading("Saving", p))
                        .child(group(
                            ["files", "restore"].map(|key| setting(s, key, dark, p).unwrap()),
                            p,
                        )),
                )
                .child(
                    col()
                        .w_full()
                        .gap(8.0)
                        .child(heading("This computer", p))
                        .child(group(
                            ["menu-bar", "open-at-login"]
                                .map(|key| setting(s, key, dark, p).unwrap()),
                            p,
                        )),
                );
            if let Some(issue) = &s.desktop.issue {
                body = body.child(copy(issue, p).wrap());
            }
            body
        }
        3 => controls(s, "sync", cx, width, dark, p),
        4 => controls(s, "shortcuts", cx, width, dark, p),
        // With every page showing, prepared updates are listed once, under Updates.
        _ => services::page(s, section, !all || section == 7, dark, p),
    }
}
/// A setting too big for one row: its name and what it covers, opening its page.
fn link(
    key: String,
    title: &str,
    detail: &str,
    p: design::Palette,
    f: impl Fn(&mut State) + 'static,
) -> El {
    row()
        .key(key)
        .role("button")
        .label(title.to_string())
        .focusable(true)
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(16.0)
        .center_y()
        .radius(12.0)
        .continuous_corners()
        .hover(p.selected)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(
                    text(title.to_string())
                        .w_full()
                        .wrap()
                        .font(TextStyle::new(14.0, 550.0))
                        .color(p.text),
                )
                .child(
                    text(detail.to_string())
                        .w_full()
                        .wrap()
                        .font(TextStyle {
                            line_height: 18.0,
                            ..TextStyle::new(12.5, 400.0)
                        })
                        .color(p.muted),
                ),
        )
        .child(rune::icon(&design::CHEVRON_RIGHT, 14.0).color(p.muted))
        .on_press(f)
}
/// One setting as a row: its own switch or button, or a link to its page.
fn entry_row(s: &State, key: &'static str, dark: bool, p: design::Palette) -> El {
    if let Some(row) = setting(s, key, dark, p) {
        return row;
    }
    let entry = finder::ENTRIES.iter().find(|e| e.key == key).unwrap();
    let section = entry.section;
    let detail = match key {
        "sync" if s.settings.needs_attention() => "Sync needs attention.",
        "updates" => match services::update_hint(&s.services.features) {
            Some((_, true)) => "An update is ready to apply.",
            Some(_) => "An update is on its way.",
            None => DETAILS[section],
        },
        _ => DETAILS[section],
    };
    link(
        format!("settings-open-{key}"),
        entry.title,
        detail,
        p,
        move |s| {
            s.settings.remember(key);
            s.settings.open(section);
        },
    )
}
/// Settings worth a look now: anything that needs you first, then the everyday ones.
pub fn suggested(s: &State) -> Vec<&'static str> {
    let mut keys = vec![];
    if s.settings.needs_attention() {
        keys.push("sync");
    }
    if services::update_hint(&s.services.features).is_some() {
        keys.push("updates");
    }
    let chosen = s.services.providers["selection"].is_object()
        || s.services.features["selection"].is_object();
    if !chosen {
        keys.push("model");
    }
    keys.extend([
        "appearance",
        "markdown-marks",
        "automatic-titles",
        "sync",
        "shortcuts",
    ]);
    let mut shown: Vec<&'static str> = vec![];
    for key in keys {
        if !shown.contains(&key) && !s.settings.recent.contains(&key) {
            shown.push(key);
        }
    }
    shown.truncate(4);
    shown
}
/// Before you type: what you changed lately, what's worth a look, and everything else.
fn home(s: &State, dark: bool, p: design::Palette) -> El {
    let list = |key: &str, label: &str, keys: &[&'static str]| {
        col()
            .key(key.to_string())
            .w_full()
            .gap(8.0)
            .child(heading(label, p))
            .child(group(keys.iter().map(|k| entry_row(s, k, dark, p)), p))
    };
    let mut body = col().key("settings-home").w_full().gap(24.0);
    if !s.settings.recent.is_empty() {
        body = body.child(list("settings-recent", "Recent", &s.settings.recent));
    }
    body.child(list("settings-suggested", "Suggested", &suggested(s)))
        .child(group(
            [link(
                "settings-browse".into(),
                "Browse all settings",
                "Every setting, page by page.",
                p,
                |s| {
                    s.settings.query = TextEdit::default();
                    s.settings.view = View::All;
                },
            )],
            p,
        ))
}
/// Back from a page to the start of Settings.
fn home_link(p: design::Palette) -> El {
    row().child(
        row()
            .key("settings-home")
            .role("button")
            .label("Back to Settings")
            .focusable(true)
            .h(26.0)
            .pl(4.0)
            .pr(10.0)
            .gap(4.0)
            .radius(7.0)
            .center_y()
            .hover(p.glass)
            .child(rune::icon(&design::CHEVRON_LEFT, 13.0).color(p.muted))
            .child(
                text("Settings")
                    .font(TextStyle::new(12.5, 500.0))
                    .color(p.muted),
            )
            .on_press(|s: &mut State| {
                s.settings.query = TextEdit::default();
                s.settings.view = View::Home;
            }),
    )
}
pub fn page(s: &State, dark: bool, _side: f32, p: design::Palette, cx: &Cx<State>) -> El {
    let section = s.settings.section;
    let searching = s.settings.searching();
    let [page_width, page_height] = cx
        .layout_size("draft-root")
        .unwrap_or([1200.0, 820.0])
        .map(|size| size / s.keyboard.zoom);
    // Every view shares one width and spacing.
    let padding = if page_width < 600.0 { 24.0 } else { 32.0 };
    let inner = (page_width.min(WIDTH) - padding * 2.0).max(1.0);
    let column = || col().w_full().max_w(WIDTH).px(padding);
    // The search lines up with the page under it, and always clears the window controls.
    let left = ((page_width - page_width.min(WIDTH)) / 2.0 + padding).max(84.0);
    let message = (!s.services.message.is_empty()).then(|| copy(&s.services.message, p).wrap());
    let body = if searching {
        finder::results(s, cx, inner, dark, p)
    } else {
        match s.settings.view {
            View::Home => home(s, dark, p).children(message),
            View::All => {
                let mut body = col()
                    .key("settings-all")
                    .w_full()
                    .gap(20.0)
                    .child(home_link(p))
                    .child(page_title("All settings", p))
                    .children(message);
                for (i, name) in SECTIONS.iter().enumerate() {
                    let mut top = col()
                        .w_full()
                        .gap(4.0)
                        .child(text(*name).font(TextStyle::new(19.0, 650.0)).color(p.text));
                    if let Some(intro) = intro(i) {
                        top = top.child(copy(intro, p).wrap().max_w(680.0));
                    }
                    body = body.child(
                        col()
                            .key(format!("settings-all-{i}"))
                            .w_full()
                            .pt(if i == 0 { 0.0 } else { 16.0 })
                            .gap(14.0)
                            .child(top)
                            .child(section_body(s, i, true, cx, inner, dark, p)),
                    );
                }
                body
            }
            View::Section => {
                let mut top = col()
                    .w_full()
                    .gap(6.0)
                    .child(page_title(SECTIONS[section], p));
                if let Some(intro) = intro(section) {
                    top = top.child(copy(intro, p).wrap().max_w(680.0));
                }
                col()
                    .w_full()
                    .gap(20.0)
                    .child(home_link(p))
                    .child(top)
                    .children(message)
                    .child(section_body(s, section, false, cx, inner, dark, p))
            }
        }
    };
    let scroll = format!("settings-scroll-{}", s.settings.place());
    col()
        .key("settings-page")
        .w_full()
        .h_full()
        .min_h(0.0)
        .child(el().h(40.0).w_full().window_drag())
        .child(session::watch(
            s,
            &scroll,
            col()
                .key(scroll.clone())
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .clip_fade(0.0, 16.0, 0.0, 0.0)
                .child(
                    col()
                        .w_full()
                        .items_center()
                        .child(column().pt(20.0).child(body))
                        .child(el().h(60.0)),
                ),
        ))
        .child(top_bar(
            s,
            left,
            SEARCH.min(page_width - left - 16.0),
            dark,
            p,
        ))
        .child(
            ui::footer(s, dark, p)
                .w(160.0)
                .absolute(0.0, (page_height - 52.0).max(0.0)),
        )
}
