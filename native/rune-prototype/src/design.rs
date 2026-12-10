//! Visual rules come from src/writing.css and src/glass.ts, not Rune's demo theme.
use super::*;
use rune::{Path, Shape};

#[derive(Clone, Copy)]
pub struct Palette {
    pub background: Color,
    pub text: Color,
    pub muted: Color,
    pub selected: Color,
    pub glass: Color,
    pub line: Color,
    pub menu: Color,
    /// Destructive menu actions, such as Delete.
    pub danger: Color,
}
/// Something needs the writer, without the alarm of a destructive red.
pub fn caution(dark: bool) -> Color {
    if dark {
        rgb(228, 178, 96)
    } else {
        rgb(158, 104, 22)
    }
}
fn rgb(r: u8, g: u8, b: u8) -> Color {
    Color {
        r: rune::color::srgb_decode(r as f32 / 255.0),
        g: rune::color::srgb_decode(g as f32 / 255.0),
        b: rune::color::srgb_decode(b as f32 / 255.0),
        a: 1.0,
    }
}
impl Palette {
    pub fn new(dark: bool) -> Self {
        if dark {
            Self {
                background: rgb(26, 26, 26),
                text: rgb(216, 216, 216),
                muted: rgb(145, 145, 145),
                selected: Color::WHITE.alpha(0.1),
                glass: Color::WHITE.alpha(0.05),
                line: Color::WHITE.alpha(0.045),
                menu: rgb(31, 31, 31),
                danger: rgb(240, 128, 128),
            }
        } else {
            Self {
                background: rgb(251, 251, 251),
                text: rgb(48, 48, 48),
                muted: rgb(115, 115, 115),
                selected: Color::BLACK.alpha(0.07),
                glass: Color::BLACK.alpha(0.035),
                line: Color::BLACK.alpha(0.045),
                menu: Color::WHITE,
                danger: rgb(196, 52, 52),
            }
        }
    }
    pub fn stage(self, dark: bool, stage: &str) -> Color {
        match (dark, stage) {
            (true, "Drafting") => rgb(157, 187, 234),
            (false, "Drafting") => rgb(59, 95, 153),
            (true, "Ready") => rgb(149, 204, 171),
            (false, "Ready") => rgb(62, 119, 83),
            (true, "Live") => rgb(194, 169, 225),
            (false, "Live") => rgb(127, 88, 163),
            (true, _) => rgb(168, 168, 168),
            _ => rgb(119, 119, 119),
        }
    }
}

struct GlassColors {
    tint: Color,
    top: Color,
    bottom: Color,
    sheen: Color,
    rim: Color,
    edge: Color,
}
impl GlassColors {
    fn new(dark: bool) -> Self {
        if dark {
            Self {
                tint: rgb(174, 194, 219).alpha(0.055),
                top: Color::WHITE.alpha(0.055),
                bottom: Color::WHITE.alpha(0.012),
                sheen: Color::WHITE.alpha(0.065),
                rim: Color::WHITE.alpha(0.28),
                edge: Color::WHITE.alpha(0.045),
            }
        } else {
            Self {
                tint: rgb(203, 213, 226).alpha(0.5),
                top: Color::WHITE.alpha(0.32),
                bottom: Color::WHITE.alpha(0.06),
                sheen: Color::WHITE.alpha(0.5),
                rim: Color::WHITE.alpha(0.95),
                edge: Color::BLACK.alpha(0.10),
            }
        }
    }
}

pub fn glass_surface(surface: El, dark: bool) -> El {
    let c = GlassColors::new(dark);
    surface
        .fill(c.tint)
        .gradient(c.top, c.bottom)
        .radial_gradient(
            [0.08, 0.0],
            [220.0, 140.0],
            [(0.0, c.sheen), (1.0, Color::TRANSPARENT)],
        )
        .border_gradient(0.75, c.rim, c.edge)
        .shadow(
            3.0,
            10.0,
            Color::BLACK.alpha(if dark { 0.18 } else { 0.09 }),
        )
}

pub fn sidebar_surface(surface: El, dark: bool, selected: bool) -> El {
    let surface = surface.w_full().radius(16.0).continuous_corners();
    if selected {
        glass_surface(surface, dark)
    } else {
        surface
    }
}

pub fn tab_surface(widths: &[f32], dark: bool) -> El {
    let width = widths.iter().sum::<f32>() + 5.25 * widths.len().saturating_sub(1) as f32;
    el().size(width, 28.0)
        .absolute(0.0, 0.0)
        .child(glass::frost(widths, dark))
        .child(glass_pill(widths, dark).absolute(0.0, 0.0))
}

pub fn prose(source: &str) -> String {
    let mut out = String::new();
    for event in Parser::new(source) {
        match event {
            Event::Text(t) | Event::Code(t) => out.push_str(&t),
            Event::SoftBreak | Event::HardBreak => out.push('\n'),
            Event::End(pulldown_cmark::TagEnd::Paragraph | pulldown_cmark::TagEnd::Heading(_)) => {
                out.push('\n')
            }
            _ => {}
        }
    }
    out
}
pub fn title(source: &str) -> String {
    prose(source)
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("Untitled")
        .trim()
        .chars()
        .take(200)
        .collect()
}
pub fn reading(source: &str) -> String {
    let seconds = prose(source).split_whitespace().count() as f32 / 238.0 * 60.0;
    if seconds < 59.5 {
        format!("{}s", seconds.round().max(1.0) as usize)
    } else {
        format!("{}m", (seconds / 60.0).round() as usize)
    }
}
pub fn characters(source: &str) -> usize {
    prose(source)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .count()
}

pub fn underlined(source: &str, color: Color) -> Vec<Span> {
    let mut out = Vec::new();
    let mut start = None;
    for (event, range) in Parser::new(source).into_offset_iter() {
        if let Event::InlineHtml(tag) = event {
            match tag.as_ref() {
                "<u>" => start = Some(range.end),
                "</u>" => {
                    if let Some(from) = start.take() {
                        out.push(Span::new(from, range.start).underline(color));
                    }
                }
                _ => {}
            }
        }
    }
    out
}
pub fn concealed(source: &str) -> Vec<Span> {
    let mut out = Vec::new();
    let mut hide = |from: usize, to: usize| {
        if from < to {
            out.push(Span::new(from, to).size(0.0).color(Color::TRANSPARENT));
        }
    };
    for (event, r) in Parser::new(source).into_offset_iter() {
        let raw = &source[r.clone()];
        match event {
            Event::Start(Tag::Heading { .. }) => {
                let n = raw
                    .bytes()
                    .take_while(|b| *b == b'#' || *b == b' ' || *b == b'\t')
                    .count();
                hide(r.start, r.start + n);
            }
            Event::Start(Tag::Strong) => {
                hide(r.start, r.start + 2);
                hide(r.end - 2, r.end);
            }
            Event::Start(Tag::Emphasis) => {
                hide(r.start, r.start + 1);
                hide(r.end - 1, r.end);
            }
            Event::Code(_) => {
                let n = raw.bytes().take_while(|b| *b == b'`').count();
                hide(r.start, r.start + n);
                hide(r.end - n, r.end);
            }
            Event::Start(Tag::Link { .. }) => {
                if let Some(close) = raw.find("](") {
                    hide(r.start, r.start + 1);
                    hide(r.start + close, r.end);
                }
            }
            Event::InlineHtml(t) if t.as_ref() == "<u>" || t.as_ref() == "</u>" => {
                hide(r.start, r.end)
            }
            // `\-` reads as `-`: the backslash only keeps the character from being formatting.
            Event::Text(t)
                if r.start > 0
                    && source.as_bytes()[r.start - 1] == b'\\'
                    && t.starts_with(|c: char| c.is_ascii_punctuation())
                    && raw.starts_with(|c: char| c.is_ascii_punctuation()) =>
            {
                hide(r.start - 1, r.start)
            }
            Event::HardBreak if raw.starts_with('\\') => hide(r.start, r.start + 1),
            _ => {}
        }
    }
    out
}

/// One continuous outline, including the scooped 5.25pt necks of Draft's tabs.
fn pill_paths(widths: &[f32]) -> (f32, Path, Path) {
    let (r, h, g, k) = (7.0, 28.0, 5.25, 0.5522848);
    let width = widths.iter().sum::<f32>() + g * (widths.len() - 1) as f32;
    let mut p = Path::new().move_to([r, 0.0]);
    let mut x = 0.0;
    let mut joins = Vec::new();
    for w in widths.iter().take(widths.len() - 1) {
        let a = x + w;
        let b = a + g;
        let q = g / 2.0;
        joins.push((a, b));
        p = p
            .line_to([a - r, 0.0])
            .cubic_to([a - r + r * k, 0.0], [a, r - r * k], [a, r])
            .cubic_to([a, r + q * k], [a + q - q * k, r + q], [a + q, r + q])
            .cubic_to([b - q + q * k, r + q], [b, r + q * k], [b, r])
            .cubic_to([b, r - r * k], [b + r - r * k, 0.0], [b + r, 0.0]);
        x = b;
    }
    p = p.line_to([width - r, 0.0]).cubic_to(
        [width - r + r * k, 0.0],
        [width, r - r * k],
        [width, r],
    );
    let top = p.clone().move_to([0.0, h - r]).line_to([0.0, r]).cubic_to(
        [0.0, r - r * k],
        [r - r * k, 0.0],
        [r, 0.0],
    );
    p = p.line_to([width, h - r]).cubic_to(
        [width, h - r + r * k],
        [width - r + r * k, h],
        [width - r, h],
    );
    for (a, b) in joins.into_iter().rev() {
        let q = g / 2.0;
        p = p
            .line_to([b + r, h])
            .cubic_to([b + r - r * k, h], [b, h - r + r * k], [b, h - r])
            .cubic_to(
                [b, h - r - q * k],
                [b - q + q * k, h - r - q],
                [b - q, h - r - q],
            )
            .cubic_to([a + q - q * k, h - r - q], [a, h - r - q * k], [a, h - r])
            .cubic_to([a, h - r + r * k], [a - r + r * k, h], [a - r, h]);
    }
    p = p
        .line_to([r, h])
        .cubic_to([r - r * k, h], [0.0, h - r + r * k], [0.0, h - r])
        .line_to([0.0, r])
        .cubic_to([0.0, r - r * k], [r - r * k, 0.0], [r, 0.0])
        .close();
    (width, p, top)
}

pub fn glass_pill(widths: &[f32], dark: bool) -> El {
    let (width, outline, top) = pill_paths(widths);
    let c = GlassColors::new(dark);
    let layer = |color| {
        el().size(width, 28.0)
            .shape(Shape::new().fill_path(&outline, color))
            .absolute(0.0, 0.0)
    };
    let faded_layer = |color, [left, top, right, bottom]: [f32; 4]| {
        el().size(width, 28.0)
            .absolute(0.0, 0.0)
            .clip_fade(left, top, right, bottom)
            .child(layer(color))
    };
    // Fade filled copies of the same contour: the sheen never fills the scoops
    // with a rectangle or leaves seams where a neck meets a lobe.
    el().size(width, 28.0)
        .child(
            layer(Color::BLACK.alpha(if dark { 0.18 } else { 0.09 }))
                .absolute(0.0, 2.0)
                .blur(2.0),
        )
        .child(layer(c.tint))
        .child(layer(c.bottom))
        .child(faded_layer(c.top, [0.0, 0.0, 0.0, 28.0]))
        .child(faded_layer(c.sheen, [0.0, 0.0, width, 28.0]))
        .child(
            el().size(width, 28.0).absolute(0.0, 0.0).shape(
                Shape::new()
                    .stroke_path(&outline, 0.65, rune::LineCap::Butt, c.edge)
                    .stroke_path(&top, 0.65, rune::LineCap::Butt, c.rim),
            ),
        )
}

pub fn fonts() -> &'static [&'static [u8]] {
    #[cfg(target_os = "macos")]
    {
        static FONTS: std::sync::OnceLock<Vec<&'static [u8]>> = std::sync::OnceLock::new();
        FONTS
            .get_or_init(|| {
                [
                    "/System/Library/Fonts/SFNS.ttf",
                    "/System/Library/Fonts/SFNSItalic.ttf",
                ]
                .iter()
                .filter_map(|path| {
                    std::fs::read(path)
                        .ok()
                        .map(|bytes| &*Box::leak(bytes.into_boxed_slice()))
                })
                .collect()
            })
            .as_slice()
    }
    #[cfg(not(target_os = "macos"))]
    {
        &[]
    }
}

// Lucide paths from the existing app. License: ../third-party/LUCIDE-LICENSE.
pub static CHEVRON_LEFT: rune::Icon = rune::Icon {
    name: "chevron-left",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m15 18-6-6 6-6"/>"#,
};
pub static CHEVRON_RIGHT: rune::Icon = rune::Icon {
    name: "chevron-right",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/>"#,
};
pub static SETTINGS: rune::Icon = rune::Icon {
    name: "settings",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle fill="none" stroke="currentColor" stroke-width="2" cx="12" cy="12" r="3"/>"#,
};
pub static CLOUD: rune::Icon = rune::Icon {
    name: "cloud",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>"#,
};
pub static CHECK: rune::Icon = rune::Icon {
    name: "check",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M20 6 9 17l-5-5"/>"#,
};
pub static UPDATE: rune::Icon = rune::Icon {
    name: "circle-arrow-up",
    view: 24.0,
    body: r#"<circle fill="none" stroke="currentColor" stroke-width="2" cx="12" cy="12" r="10"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m16 12-4-4-4 4"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 16V8"/>"#,
};
pub static SEARCH: rune::Icon = rune::Icon {
    name: "search",
    view: 24.0,
    body: r#"<circle fill="none" stroke="currentColor" stroke-width="2" cx="11" cy="11" r="8"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="m21 21-4.3-4.3"/>"#,
};
pub static LINK: rune::Icon = rune::Icon {
    name: "link",
    view: 24.0,
    body: r#"<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>"#,
};

// Provider logos from Simple Icons 13.21.0 (CC0 1.0, https://simpleicons.org). Trademarks belong to their owners.
pub static CLAUDE_LOGO: rune::Icon = rune::Icon {
    name: "claude",
    view: 24.0,
    body: r#"<path fill="currentColor" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/>"#,
};
pub static OPENAI_LOGO: rune::Icon = rune::Icon {
    name: "openai",
    view: 24.0,
    body: r#"<path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/>"#,
};
pub static GEMINI_LOGO: rune::Icon = rune::Icon {
    name: "gemini",
    view: 24.0,
    body: r#"<path fill="currentColor" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/>"#,
};

/// A local agent's logo in its brand color, or nothing for an agent Draft doesn't know.
pub fn provider_logo(id: &str, size: f32, dark: bool, text: Color) -> Option<rune::El> {
    let (icon, color) = match id {
        "claude" => (&CLAUDE_LOGO, rgb(217, 119, 87)),
        "codex" => (&OPENAI_LOGO, text),
        "gemini" => (
            &GEMINI_LOGO,
            if dark {
                rgb(155, 140, 255)
            } else {
                rgb(66, 103, 230)
            },
        ),
        _ => return None,
    };
    Some(rune::icon(icon, size).color(color))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn escapes_read_as_the_characters_they_protect() {
        let source = "a \\- b \\$5 c\\\\d `e \\-`\nline\\\nnext";
        let hidden: Vec<_> = concealed(source)
            .iter()
            .map(|span| {
                (
                    span.start as usize,
                    &source[span.start as usize..span.end as usize],
                )
            })
            .collect();
        let at = |s: &str| source.find(s).unwrap();
        assert_eq!(
            hidden,
            [
                (at("\\-"), "\\"),
                (at("\\$"), "\\"),
                (at("\\\\"), "\\"),
                (at("`"), "`"),
                (source.rfind('`').unwrap(), "`"),
                (at("\\\n"), "\\"),
            ],
            "escapes and the hard break's backslash hide; a backslash in code stays"
        );
    }
}
