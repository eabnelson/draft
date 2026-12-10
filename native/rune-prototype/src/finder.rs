//! Settings starts with a search. Say what you want: if Draft already does it, change it
//! right here; if it doesn't, build it as your own feature with your connected model.
use super::*;

/// A setting Draft has, described the way people ask for it.
pub struct Entry {
    pub key: &'static str,
    pub title: &'static str,
    pub section: usize,
    pub words: &'static [&'static str],
}

pub const ENTRIES: &[Entry] = &[
    Entry {
        key: "appearance",
        title: "Appearance",
        section: 0,
        words: &[
            "dark mode",
            "light mode",
            "dark",
            "light",
            "theme",
            "night",
            "colors",
            "system",
            "appearance",
        ],
    },
    Entry {
        key: "markdown-marks",
        title: "Markdown marks",
        section: 1,
        words: &[
            "markdown",
            "marks",
            "symbols",
            "syntax",
            "formatting",
            "asterisks",
            "hashes",
            "source",
            "raw",
            "hide",
            "show",
        ],
    },
    Entry {
        key: "automatic-titles",
        title: "Automatic titles and summaries",
        section: 1,
        words: &[
            "titles",
            "title",
            "summaries",
            "summary",
            "automatic",
            "ai",
            "suggest",
            "name",
            "rename",
        ],
    },
    Entry {
        key: "files",
        title: "Where drafts are saved",
        section: 2,
        words: &[
            "files", "folder", "location", "save", "saved", "autosave", "disk", "where", "reload",
        ],
    },
    Entry {
        key: "menu-bar",
        title: "Menu bar icon",
        section: 2,
        words: &["menu bar", "tray", "icon", "status bar", "hide", "show"],
    },
    Entry {
        key: "open-at-login",
        title: "Open at login",
        section: 2,
        words: &[
            "login",
            "startup",
            "launch",
            "boot",
            "start",
            "automatically",
            "open",
        ],
    },
    Entry {
        key: "restore",
        title: "Restore an archived draft",
        section: 2,
        words: &[
            "restore",
            "archived",
            "archive",
            "undelete",
            "recover",
            "deleted",
            "bring back",
        ],
    },
    Entry {
        key: "sync",
        title: "Sync with Zo",
        section: 3,
        words: &[
            "sync",
            "zo",
            "backup",
            "back up",
            "cloud",
            "devices",
            "workspace",
            "share",
        ],
    },
    Entry {
        key: "shortcuts",
        title: "Keyboard shortcuts",
        section: 4,
        words: &[
            "keyboard",
            "shortcuts",
            "shortcut",
            "keys",
            "hotkeys",
            "keybindings",
        ],
    },
    Entry {
        key: "model",
        title: "Model",
        section: 5,
        words: &[
            "model",
            "claude",
            "codex",
            "gemini",
            "antigravity",
            "openai",
            "anthropic",
            "google",
            "ai",
            "llm",
            "agent",
            "provider",
            "sign in",
        ],
    },
    Entry {
        key: "updates",
        title: "Updates",
        section: 7,
        words: &[
            "update", "updates", "version", "upgrade", "rollback", "undo", "release",
        ],
    },
];

const STOP: &[&str] = &[
    "a", "an", "the", "to", "my", "me", "i", "im", "in", "on", "of", "for", "and", "or", "it",
    "its", "is", "be", "can", "could", "want", "would", "like", "please", "with", "when", "while",
    "so", "do", "does", "how", "let", "lets", "that", "this", "there", "turn", "set", "use", "get",
    "just", "way", "make", "have", "has", "need", "you", "your", "draft", "app", "should", "every",
    "each", "at", "by", "from", "off", "be", "than", "more", "less",
];

fn tokens(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty() && !STOP.contains(w))
        .map(str::to_owned)
        .collect()
}

/// Edits needed to turn one word into another, for typos such as "markdwn".
fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut prev = row[0];
        row[0] = i + 1;
        for j in 0..b.len() {
            let next = (prev + usize::from(ca != b[j]))
                .min(row[j] + 1)
                .min(row[j + 1] + 1);
            prev = row[j + 1];
            row[j + 1] = next;
        }
    }
    row[b.len()]
}

fn word_score(query: &str, word: &str) -> f32 {
    if query == word {
        return 1.0;
    }
    let short = query.len().min(word.len());
    if short >= 3 && (word.starts_with(query) || query.starts_with(word)) {
        return 0.85;
    }
    if short >= 5 && distance(query, word) <= if short >= 8 { 2 } else { 1 } {
        return 0.7;
    }
    0.0
}

/// How well a request matches a description, from 0 to about 1.
pub fn score(query: &str, title: &str, words: &[&str]) -> f32 {
    let asked = tokens(query);
    if asked.is_empty() {
        return 0.0;
    }
    let mut known = tokens(title);
    for phrase in words {
        known.extend(tokens(phrase));
    }
    let matched: f32 = asked
        .iter()
        .map(|q| known.iter().map(|w| word_score(q, w)).fold(0.0, f32::max))
        .sum();
    let lower = query.to_lowercase();
    // A whole phrase like "menu bar" or "dark mode" says more than its words apart.
    let phrase = words.iter().any(|w| w.contains(' ') && lower.contains(w));
    matched / asked.len() as f32 + if phrase { 0.3 } else { 0.0 }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Hit {
    Setting(usize),
    Feature {
        id: String,
        title: String,
        description: String,
    },
}

/// Matches worth showing, best first. A match at or above STRONG is "Draft already does this".
pub const SHOW: f32 = 0.45;
pub const STRONG: f32 = 0.7;
pub fn search(query: &str, features: &Value) -> Vec<(f32, Hit)> {
    let mut hits: Vec<(f32, Hit)> = ENTRIES
        .iter()
        .enumerate()
        .map(|(i, e)| (score(query, e.title, e.words), Hit::Setting(i)))
        .collect();
    for feature in features["current"]["features"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if feature["state"] != "active" {
            continue;
        }
        let id = feature["id"].as_str().unwrap_or_default().to_owned();
        let title = feature["title"].as_str().unwrap_or_default().to_owned();
        let description = feature["description"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let words: Vec<&str> = description.split_whitespace().collect();
        // Features describe themselves in sentences, so they count a little less than settings.
        let s = score(query, &title, &words) * 0.85;
        hits.push((
            s,
            Hit::Feature {
                id,
                title,
                description,
            },
        ));
    }
    hits.retain(|(s, _)| *s >= SHOW);
    hits.sort_by(|a, b| b.0.total_cmp(&a.0));
    hits.truncate(4);
    hits
}

/// Whether a draft contains every word of a sidebar search, ignoring case.
pub fn note_matches(query: &str, fields: &[&str]) -> bool {
    let haystack = fields.join("\n").to_lowercase();
    query
        .to_lowercase()
        .split_whitespace()
        .all(|word| haystack.contains(word))
}

/// Leave search and show a section.
fn open(s: &mut State, section: usize) {
    s.settings.open(section);
}

fn small(label: impl Into<String>, p: design::Palette) -> El {
    text(label.into())
        .w_full()
        .wrap()
        .font(TextStyle::new(12.5, 400.0))
        .color(p.muted)
}

/// The connected agents that can build a feature, and which one will.
fn agents(s: &State, dark: bool, p: design::Palette) -> (El, Option<String>) {
    let Some(providers) = s.services.providers["providers"].as_array() else {
        return (
            small("Looking for Claude Code, Codex, and Gemini…", p),
            None,
        );
    };
    let selection = if s.services.providers["selection"].is_object() {
        &s.services.providers["selection"]
    } else {
        &s.services.features["selection"]
    };
    let mut builder = None;
    let mut list = row().key("search-agents").w_full().gap(8.0);
    for provider in providers {
        let id = provider["id"].as_str().unwrap_or_default().to_owned();
        let name = provider["name"].as_str().unwrap_or("Agent").to_owned();
        let ready = provider["ready"] == true;
        let chosen = ready && selection["provider"] == id.as_str();
        if chosen {
            builder = Some(name.clone());
        }
        let state = if chosen {
            "Builds it"
        } else if ready {
            "Ready"
        } else if provider["installed"] == true {
            "Sign in first"
        } else {
            "Not installed"
        };
        let model = provider["models"]
            .as_array()
            .and_then(|models| {
                models
                    .iter()
                    .find(|m| m["isDefault"] == true)
                    .or_else(|| models.first())
            })
            .and_then(|m| m["id"].as_str())
            .map(str::to_owned);
        let mut chip = col()
            .key(format!("search-agent-{id}"))
            .role("button")
            .label(format!("{name}, {state}"))
            .focusable(true)
            .grow(1.0)
            .min_w(0.0)
            .padding(12.0)
            .gap(3.0)
            .radius(12.0)
            .continuous_corners()
            .fill(if chosen { p.selected } else { p.glass })
            .hover(p.selected)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .children(design::provider_logo(&id, 15.0, dark, p.text))
                    .child(
                        text(name.clone())
                            .grow(1.0)
                            .min_w(0.0)
                            .truncate()
                            .font(TextStyle::new(14.0, 600.0))
                            .color(p.text),
                    )
                    .child(if chosen {
                        rune::icon(&design::CHECK, 14.0).color(p.text)
                    } else {
                        el().size(8.0, 8.0).radius(4.0).fill(if ready {
                            p.stage(dark, "Ready")
                        } else {
                            p.muted
                        })
                    }),
            )
            .child(text(state).font(TextStyle::new(12.0, 400.0)).color(p.muted));
        chip = chip.on_press(move |s: &mut State| {
            if !ready {
                open(s, 5);
            } else if let Some(model) = &model {
                let choice = json!({"provider":id,"model":model});
                if s.services.providers["selection"]["provider"] != id.as_str() {
                    s.services.providers["selection"] = choice.clone();
                    services::request(s, "/api/providers/select", Some(choice));
                }
            }
        });
        list = list.child(chip);
    }
    (list, builder)
}

/// What Settings shows while you search.
pub fn results(s: &State, cx: &Cx<State>, width: f32, dark: bool, p: design::Palette) -> El {
    let query = s.settings.query.text.trim().to_owned();
    let hits = search(&query, &s.services.features);
    let strong = hits.first().is_some_and(|(score, _)| *score >= STRONG);
    let mut body = col().key("search-results").w_full().gap(14.0);
    if !s.services.message.is_empty() {
        body = body.child(settings::copy(&s.services.message, p).wrap());
    }
    if !hits.is_empty() {
        body = body.child(
            text(if strong {
                "Draft already does this"
            } else {
                "Did you mean"
            })
            .font(TextStyle::new(15.0, 600.0))
            .color(p.text),
        );
    }
    // Each match shows its own controls, so you change it right here.
    for (n, (_, hit)) in hits.iter().enumerate() {
        let (title, place, controls) = match hit {
            Hit::Setting(i) => {
                let e = &ENTRIES[*i];
                let mut controls = settings::controls(s, e.key, cx, width, dark, p);
                if matches!(e.key, "menu-bar" | "open-at-login")
                    && let Some(issue) = &s.desktop.issue
                {
                    controls = col()
                        .w_full()
                        .gap(8.0)
                        .child(controls)
                        .child(settings::copy(issue, p).wrap());
                }
                // A one-line setting names itself, so only bigger ones get a title.
                let title = settings::setting(s, e.key, dark, p)
                    .is_none()
                    .then(|| e.title.to_owned());
                // "Appearance" on the Appearance page needs saying once.
                let place = if title.as_deref() == Some(settings::SECTIONS[e.section]) {
                    ""
                } else {
                    settings::SECTIONS[e.section]
                };
                (title, place, controls)
            }
            Hit::Feature { id, .. } => {
                let feature = s.services.features["current"]["features"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|f| f["id"] == id.as_str());
                (
                    None,
                    settings::SECTIONS[6],
                    settings::group(feature.map(|f| services::feature_row(f, dark, p)), p),
                )
            }
        };
        // Bigger settings get their name with the page beside it; a one-line setting
        // names itself, so it only says which page it's on.
        let top = match title {
            Some(title) => row()
                .w_full()
                .gap(8.0)
                .px(4.0)
                .center_y()
                .child(
                    text(title)
                        .grow(1.0)
                        .min_w(0.0)
                        .truncate()
                        .font(TextStyle::new(15.0, 600.0))
                        .color(p.text),
                )
                .child(text(place).font(TextStyle::new(12.5, 500.0)).color(p.muted)),
            None => settings::heading(place, p),
        };
        body = body.child(
            col()
                .key(format!("search-hit-{n}"))
                .w_full()
                .gap(8.0)
                .child(top)
                .child(controls),
        );
    }

    // Anything Draft can't do yet can become your own feature.
    let (agents, builder) = agents(s, dark, p);
    let headline = if hits.is_empty() {
        "Draft can’t do this yet"
    } else if strong {
        "Want something different?"
    } else {
        "Not what you meant?"
    };
    let request = query.clone();
    let mut build = col()
        .key("search-build")
        .w_full()
        .padding(16.0)
        .radius(12.0)
        .fill(p.glass)
        .gap(10.0)
        .child(text(headline).font(TextStyle::new(15.0, 600.0)).color(p.text))
        .child(
            settings::copy(
                format!("Build “{query}” as your own feature. Draft checks it before you apply it and keeps it through official updates."),
                p,
            )
            .wrap(),
        )
        .child(agents);
    build = build.child(match builder {
        Some(name) => settings::action(
            "search-build-it",
            &format!("Build it with {name}"),
            dark,
            p,
            move |s, _| {
                services::request(
                    s,
                    "/api/updates/request",
                    Some(json!({"kind":"add","request":request})),
                );
                // Its progress shows on the Features page.
                open(s, 6);
            },
        ),
        None => settings::action(
            "search-build-it",
            "Choose a model to build it",
            dark,
            p,
            |s, _| open(s, 5),
        ),
    });
    body.child(build)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn best(query: &str) -> Option<&'static str> {
        match search(query, &Value::Null).first() {
            Some((score, Hit::Setting(i))) if *score >= STRONG => Some(ENTRIES[*i].key),
            _ => None,
        }
    }

    #[test]
    fn notes_match_every_word_anywhere() {
        let draft = [
            "Launch notes",
            "",
            "# Launch\nShip the **Draft** beta on Friday.",
        ];
        assert!(note_matches("launch friday", &draft));
        assert!(note_matches("DRAFT beta", &draft));
        assert!(!note_matches("launch monday", &draft));
    }

    #[test]
    fn finds_settings_in_everyday_words() {
        assert_eq!(best("dark mode"), Some("appearance"));
        assert_eq!(best("hide the markdown symbols"), Some("markdown-marks"));
        assert_eq!(best("markdwn"), Some("markdown-marks"));
        assert_eq!(best("launch at startup"), Some("open-at-login"));
        assert_eq!(best("hide the menu bar icon"), Some("menu-bar"));
        assert_eq!(best("back up my drafts to zo"), Some("sync"));
        assert_eq!(best("keyboard shortcuts"), Some("shortcuts"));
        assert_eq!(best("automatic titles"), Some("automatic-titles"));
    }

    #[test]
    fn new_ideas_are_not_mistaken_for_settings() {
        assert_eq!(best("show a word count at the bottom of each draft"), None);
        assert_eq!(best("export to pdf"), None);
        assert!(search("", &Value::Null).is_empty());
    }

    #[test]
    fn installed_features_count_as_already_there() {
        let features = json!({"current":{"features":[
            {"id":"images","state":"active","title":"Images for social","description":"Paste images into a draft, then crop them for Instagram, TikTok, or YouTube."},
            {"id":"old","state":"removed","title":"Word count","description":"Counts words."}
        ]}});
        let hits = search("crop images for instagram", &features);
        assert!(matches!(&hits[0].1, Hit::Feature { title, .. } if title == "Images for social"));
        assert!(
            search("word count", &features).is_empty(),
            "removed features don't match"
        );
    }

    #[test]
    fn real_feature_list_separates_found_from_new() {
        let features: Value = serde_json::from_str(include_str!("../../../features.json")).unwrap();
        let catalog = json!({"current": features});
        let top = search("crop an image for instagram", &catalog);
        assert!(
            matches!(top.first(), Some((score, Hit::Feature { title, .. })) if title == "Images for social" && *score >= SHOW),
            "{top:?}"
        );
        let new = search("show a word count at the bottom of each draft", &catalog);
        assert!(
            new.first().is_none_or(|(score, _)| *score < STRONG),
            "{new:?}"
        );
    }
}
