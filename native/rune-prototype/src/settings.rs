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
pub struct Preferences {
    pub section: usize,
    pub status: SyncStatus,
    pub issue: Option<String>,
    pub busy: bool,
    setup_copied: bool,
    workspaces: Vec<Value>,
    pub(super) folder: TextEdit,
    jobs: Option<mpsc::Sender<Request>>,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            section: 0,
            status: SyncStatus {
                state: "off".into(),
                ..Default::default()
            },
            issue: None,
            busy: false,
            setup_copied: false,
            workspaces: vec![],
            folder: TextEdit::new("/workspace/Draft"),
            jobs: None,
        }
    }
}
impl Preferences {
    pub fn cycle(&mut self, reverse: bool) {
        self.section =
            (self.section + if reverse { SECTIONS.len() - 1 } else { 1 }) % SECTIONS.len();
    }
    pub fn needs_attention(&self) -> bool {
        self.status.needs_attention() || self.issue.is_some()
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
    s.settings.section = 3;
    s.context = None;
    s.item_menu = None;
}
pub fn open_updates(s: &mut State) {
    s.preferences = true;
    s.settings.section = 7;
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
    let summary = col()
        .key("sync-status")
        .role("status")
        .label(format!("{}. {detail}", headline.trim_end_matches('…')))
        .w_full()
        .padding(16.0)
        .radius(12.0)
        .fill(p.glass)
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
        "off" => {
            body = body.child(button("sync-sign-in", "Sign in to Zo", p, |s, _| {
                s.settings.request("/sync/sign-in", json!({}))
            }));
        }
        "needs-credentials" => {
            body = body.child(button("sync-sign-in", "Reconnect to Zo", p, |s, _| {
                s.settings.request("/sync/sign-in", json!({}))
            }));
        }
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
                body = body.child(button(
                    &format!("workspace-{id}"),
                    &label,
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
                .child(button("sync-choose-folder", "Use this folder", p, |s, _| s.settings.request("/sync/folder", json!({"path":s.settings.folder.text}))));
        }
        "signing-in" => {}
        state => {
            let label = if state == "synced" && issue.is_none() {
                "Sync now"
            } else {
                "Try syncing again"
            };
            body = body.child(button("sync-retry", label, p, |s, _| {
                s.settings.request("/sync/now", json!({}))
            }))
        }
    }
    if matches!(status.state.as_str(), "off" | "needs-credentials" | "error") {
        body = body
            .child(copy("First time connecting? Give the setup prompt to an agent in your Zo workspace, then sign in as the Draft service account.", p))
            .child(button("sync-copy-setup", if s.settings.setup_copied { "Setup prompt copied" } else { "Copy setup prompt" }, p, |s, tx| {
                tx.copy(include_str!("../../../src/zo-setup.txt").trim());
                s.settings.setup_copied = true;
            }));
    }
    if status.state != "off" {
        body = body.child(button("sync-disconnect", "Stop syncing", p, |s, _| {
            s.settings.request("/sync/disconnect", json!({}))
        }));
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
fn header(section: usize, sidebar: bool, dark: bool, p: design::Palette) -> El {
    let title = SECTIONS[section];
    let widths = [title.chars().count() as f32 * 6.3 + 26.0, 66.4];
    row()
        .key("settings-header")
        .role("heading")
        .label(format!("{title} settings"))
        .w_full()
        .h(40.0)
        .absolute(0.0, 0.0)
        .window_drag()
        .child(
            row()
                .key("settings-header-tabs")
                .absolute(if sidebar { 8.0 } else { 84.0 }, 6.0)
                .h(28.0)
                .gap(5.25)
                .child(design::tab_surface(&widths, dark))
                .child(
                    row()
                        .w(widths[0])
                        .h(28.0)
                        .px(13.0)
                        .center_y()
                        .child(text(title).font(TextStyle::new(12.5, 550.0)).color(p.text)),
                )
                .child(
                    row().w(widths[1]).h(28.0).px(10.0).center_y().child(
                        text("Settings")
                            .font(TextStyle::new(11.5, 400.0))
                            .color(p.muted),
                    ),
                ),
        )
}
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
pub fn page(s: &State, dark: bool, side: f32, p: design::Palette, cx: &Cx<State>) -> El {
    let section = s.settings.section;
    let side = if s.sidebar { side.max(210.0) } else { 0.0 };
    let [page_width, page_height] = cx
        .layout_size("draft-root")
        .unwrap_or([1200.0, 820.0])
        .map(|size| size / s.keyboard.zoom);
    let main_width = (page_width - side - if s.sidebar { 1.0 } else { 0.0 }).max(1.0);
    let mut list = col().w_full().px(8.0).gap(4.0);
    for (i, label) in SECTIONS.iter().enumerate() {
        let selected = section == i;
        let item = col()
            .key(format!("settings-section-{i}"))
            .role("button")
            .label(*label)
            .focusable(true)
            .padding(10.0)
            .gap(4.0)
            .hover(if selected {
                Color::TRANSPARENT
            } else {
                p.glass
            })
            .child(
                text(*label)
                    .w_full()
                    .truncate()
                    .font(TextStyle::new(13.0, 550.0))
                    .color(p.text),
            )
            .child(
                text(DETAILS[i])
                    .w_full()
                    .wrap()
                    .max_lines(2)
                    .font(TextStyle {
                        line_height: 16.8,
                        ..TextStyle::new(12.0, 400.0)
                    })
                    .color(p.muted),
            )
            .on_press(move |s: &mut State| s.settings.section = i);
        list = list.child(design::sidebar_surface(item, dark, selected));
    }
    let nav = col()
        .key("settings-sidebar")
        .w(side)
        .h_full()
        .min_h(0.0)
        .child(el().h(40.0).w_full().window_drag())
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(list),
        )
        .child(ui::footer(s, dark, p));
    let mut body = col()
        .w_full()
        .max_w(680.0)
        .padding(32.0)
        .gap(14.0)
        .child(page_title(SECTIONS[section], p));
    match section {
        0 => {
            let padding = if main_width < 600.0 { 24.0 } else { 32.0 };
            body = col().w_full().max_w(960.0).padding(padding).gap(24.0)
                .child(col().w_full().gap(6.0)
                    .child(page_title("Appearance", p))
                    .child(copy("Choose your light, or let Draft follow your device.", p).wrap()))
                .child(appearance::choices(s, cx, (main_width.min(960.0) - padding * 2.0).max(1.0), dark, p));
        }
        1 => body = body.child(copy("Markdown formatting stays in your files. Show the formatting marks while you write, or keep them out of the way.", p))
            .child(button("source", if s.source { "Hide Markdown marks" } else { "Show Markdown marks" }, p, |s, _| s.set_source(!s.source)))
            .child(button("writing-assistance",if s.writing.enabled{"Turn off automatic titles and summaries"}else{"Enable automatic titles and summaries"},p,|s,_|s.writing.enabled = !s.writing.enabled))
            .child(copy("When enabled, the model you choose receives draft text to suggest titles and summaries after you pause.",p).wrap()),
        2 => {
            let folder = std::env::var("DRAFT_RUNE_DATA_ROOT").unwrap_or_default();
            body = body.child(copy("Drafts are saved automatically as Markdown files.", p))
                .child(copy(PathBuf::from(folder).join("Drafts").display().to_string(), p))
                .child(button("reload", "Reload files", p, |s, _| { s.preferences = false; s.reload(false); }));
            let menu=s.services.desktop["menuBarIcon"].as_bool().unwrap_or(true);
            let login=s.services.desktop["openAtLogin"].as_bool().unwrap_or(false);
            body=body.child(button("desktop-tray",if menu{"Hide menu bar / tray icon"}else{"Show menu bar / tray icon"},p,move|s,_|services::request(s,"/desktop/preferences",Some(json!({"menuBarIcon":!menu})))))
                .child(button("desktop-login",if login{"Stop opening at login"}else{"Open at login"},p,move|s,_|services::request(s,"/desktop/preferences",Some(json!({"openAtLogin":!login})))));
            if let Some(issue)=&s.desktop.issue{body=body.child(copy(issue,p).wrap());}
            if !s.services.message.is_empty(){body=body.child(copy(&s.services.message,p).wrap());}
            if s.archived > 0 {
                body = body.child(button("restore", "Restore last archived draft", p, |s, _| {
                    s.preferences = false;
                    s.reload(false);
                    if !s.docs.iter().any(|d| d.pending_action) && let Some(jobs) = &s.jobs { let _ = jobs.send(Job::Restore(s.generation)); }
                }));
            }
        }
        3 => body = body.child(sync(s, dark, p)),
        4 => {
            let padding = if main_width < 600.0 { 24.0 } else { 32.0 };
            body = col().w_full().max_w(1180.0).padding(padding).gap(24.0)
                .child(col().w_full().gap(6.0)
                    .child(page_title("Keyboard shortcuts", p))
                    .child(copy("Press the keys together. “or” separates alternatives.", p).wrap()))
                .child(shortcut_help::grid(cx, (main_width.min(1180.0) - padding * 2.0).max(1.0), dark, p));
            if let Some(error) = &s.keyboard.shortcut_error { body = body.child(copy(error, p)); }
        }
        _ => body = body.child(services::page(s, dark, p)),
    }
    let mut page = row().key("settings-page").w_full().h_full().min_h(0.0);
    if s.sidebar {
        page = page.child(nav).child(el().w(1.0).h_full().fill(p.line));
    }
    page = page.child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .min_h(0.0)
            .child(session::watch(
                s,
                &format!("settings-scroll-{section}"),
                col()
                    .key(format!("settings-scroll-{section}"))
                    .w_full()
                    .h_full()
                    .min_h(0.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .clip_fade(0.0, 22.0, 0.0, 0.0)
                    .child(
                        col()
                            .w_full()
                            .items_center()
                            .child(el().h(40.0))
                            .child(body)
                            .child(el().h(if s.sidebar { 0.0 } else { 52.0 })),
                    ),
            ))
            .child(header(section, s.sidebar, dark, p)),
    );
    if !s.sidebar {
        page = page.child(
            ui::footer(s, dark, p)
                .w(160.0)
                .absolute(0.0, (page_height - 52.0).max(0.0)),
        );
    }
    page
}
