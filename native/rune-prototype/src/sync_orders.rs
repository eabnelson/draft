//! Every order in which typing, composition, sync, saves and their replies can
//! interleave, up to a bounded length, through the real reconciliation code. The
//! store here is a small stand-in; tests/sync-orders.test.ts covers the real one.
use super::*;

const STEPS: [&str; 10] = [
    "type", "compose", "commit", "cancel", "sync", "save", "reply", "fail", "fetch", "deliver",
];

/// Merges like `DraftStore.save`, from the first change the window hasn't seen.
struct Store {
    text: String,
    seq: u64,
    pulls: Vec<(u64, String)>,
}
impl Store {
    fn save(&mut self, text: &str, seen: u64) -> (u64, Option<String>) {
        let unseen: Vec<_> = self.pulls.iter().filter(|p| p.0 > seen).cloned().collect();
        let mut merged = text.to_owned();
        if let Some((_, base)) = unseen.first() {
            if text == base {
                merged = self.text.clone();
            } else if self.text != *base {
                for word in self.text.split(' ') {
                    if !merged.split(' ').any(|w| w == word) {
                        merged = format!("{merged} {word}");
                    }
                }
            }
            self.pulls = vec![(unseen.last().unwrap().0, text.to_owned())];
        }
        self.text = merged.clone();
        (self.seq, (merged != text).then_some(merged))
    }
}

struct Window<'a> {
    s: &'a mut State,
    store: Store,
    raw: Value,
    sent: Option<(u64, u64, Option<String>)>,
    fetched: Option<Value>,
    since: u64,
    words: Vec<String>,
}
impl<'a> Window<'a> {
    fn open(s: &'a mut State, raw: &Value) -> Self {
        s.docs.clear();
        s.remote = sync::Remote::default();
        s.install(Library {
            active: raw["id"].as_str().unwrap().into(),
            drafts: vec![raw.clone()],
            archived: 0,
            seq: 0,
            histories: HashMap::new(),
        });
        Self {
            s,
            store: Store {
                text: raw["versions"][0]["text"].as_str().unwrap().into(),
                seq: 0,
                pulls: vec![],
            },
            raw: raw.clone(),
            sent: None,
            fetched: None,
            since: 0,
            words: vec![],
        }
    }
    fn draft(&self, text: &str) -> Value {
        let mut raw = self.raw.clone();
        raw["versions"][0]["text"] = json!(text);
        raw
    }
    fn word(&mut self, from: &str) -> String {
        self.words.push(format!("{from}{}", self.words.len()));
        format!(" {}", self.words.last().unwrap())
    }
    /// False when the step has nothing to do here.
    fn step(&mut self, step: &str) -> bool {
        let composing = self.s.docs[0].versions[0].edit.preedit().is_some();
        let end = |edit: &mut TextEdit| {
            edit.anchor = edit.text.len();
            edit.focus = edit.text.len();
        };
        match step {
            "type" if !composing => {
                let word = self.word("typed");
                let d = &mut self.s.docs[0];
                end(&mut d.versions[0].edit);
                d.versions[0].edit.insert(&word);
                d.revision += 1;
            }
            "compose" if !composing => {
                let edit = &mut self.s.docs[0].versions[0].edit;
                end(edit);
                edit.ime(&rune::Ime::Preedit("に".into(), Some((0, 3)), vec![]));
            }
            "commit" if composing => {
                let word = self.word("composed");
                let d = &mut self.s.docs[0];
                d.versions[0].edit.ime(&rune::Ime::Commit(word));
                d.revision += 1;
            }
            "cancel" if composing => {
                let edit = &mut self.s.docs[0].versions[0].edit;
                edit.ime(&rune::Ime::Preedit(String::new(), None, vec![]));
            }
            "sync" => {
                let word = self.word("synced");
                self.store.seq += 1;
                let before = self.store.text.clone();
                self.store.pulls.push((self.store.seq, before));
                self.store.text += &word;
            }
            "save" => {
                let d = &mut self.s.docs[0];
                if d.revision == d.saved || d.queued.is_some() {
                    return false;
                }
                let Job::Save(_, revision, draft, seen, _) = d.save_job() else {
                    unreachable!()
                };
                d.queued = Some(revision);
                let text = draft["versions"][0]["text"].as_str().unwrap();
                let (seq, merged) = self.store.save(text, seen);
                self.sent = Some((revision, seq, merged));
            }
            "reply" | "fail" => {
                let Some((revision, seq, merged)) = self.sent.take() else {
                    return false;
                };
                // A failed reply can follow a save that reached the files.
                let result = if step == "fail" {
                    Err("Timed out".into())
                } else {
                    Ok(match merged {
                        Some(text) => json!({"seq":seq,"draft":self.draft(&text)}),
                        None => json!({"seq":seq}),
                    })
                };
                let id = self.s.docs[0].id().to_owned();
                sync::saved(self.s, &id, revision, result);
            }
            "fetch" => {
                if self.fetched.is_some() || self.store.seq <= self.since {
                    return false;
                }
                self.since = self.store.seq;
                let draft = self.draft(&self.store.text);
                self.fetched = Some(json!({"seq":self.since,"changes":[
                    {"id":self.raw["id"],"seq":self.since,"draft":draft}]}));
            }
            "deliver" => {
                let Some(changes) = self.fetched.take() else {
                    return false;
                };
                sync::received(self.s, changes);
            }
            _ => return false,
        }
        // Each frame looks for changes that have become safe to show.
        sync::poll(self.s);
        true
    }
    fn settle(&mut self) -> Option<String> {
        self.step("cancel");
        for _ in 0..8 {
            for step in ["reply", "save", "fetch", "deliver"] {
                self.step(step);
            }
        }
        let shown = &self.s.docs[0].versions[0].edit.text;
        for (place, text) in [("files", &self.store.text), ("window", shown)] {
            for word in &self.words {
                if !text.split(' ').any(|w| w == word) {
                    let kind = word.trim_end_matches(|c: char| c.is_ascii_digit());
                    return Some(format!("{kind} writing missing from the {place}"));
                }
            }
        }
        None
    }
}

pub fn run() {
    let depth = std::env::var("DRAFT_ORDERS").map_or(6, |v| v.parse().unwrap());
    let mut s = State::load();
    let mut raw = s.docs[0].snapshot();
    raw["versions"] = json!([raw["versions"][0]]);
    raw["versions"][0]["text"] = json!("start");
    raw["hiddenVersions"] = json!([]);
    let mut level = vec![Vec::<&str>::new()];
    let (mut orders, mut found) = (0, std::collections::BTreeMap::new());
    for _ in 0..depth {
        let mut next = vec![];
        for path in &level {
            for step in STEPS {
                let mut window = Window::open(&mut s, &raw);
                if !path.iter().all(|step| window.step(step)) || !window.step(step) {
                    continue;
                }
                let mut path = path.clone();
                path.push(step);
                orders += 1;
                if let Some(problem) = window.settle() {
                    let entry = found.entry(problem).or_insert((0, path.join(" → ")));
                    entry.0 += 1;
                }
                next.push(path);
            }
        }
        level = next;
    }
    assert!(
        found.is_empty(),
        "{orders} orders of up to {depth} steps lose writing: {found:#?}"
    );
    println!(
        "PASS {orders} orders of typing, composition, sync, saves and replies keep all writing"
    );
}
