use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Text,
    Link,
    Email,
    Color,
    Code,
    Image,
    Files,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Text => "text",
            Kind::Link => "link",
            Kind::Email => "email",
            Kind::Color => "color",
            Kind::Code => "code",
            Kind::Image => "image",
            Kind::Files => "files",
        }
    }
}

/// Classifies clipboard text into a display kind (PRD F2-4).
pub fn classify_text(text: &str) -> Kind {
    let t = text.trim();
    let single_token = !t.contains(char::is_whitespace);
    if single_token && is_link(t) {
        Kind::Link
    } else if single_token && is_email(t) {
        Kind::Email
    } else if is_color(t) {
        Kind::Color
    } else if looks_like_code(t) {
        Kind::Code
    } else {
        Kind::Text
    }
}

fn is_link(t: &str) -> bool {
    let lower = t.to_ascii_lowercase();
    let rest = ["https://", "http://", "ftp://", "www."]
        .iter()
        .find_map(|p| lower.strip_prefix(p));
    rest.is_some_and(|r| r.starts_with("localhost") || (r.len() > 2 && r.contains('.')))
}

fn is_email(t: &str) -> bool {
    let Some((local, domain)) = t.split_once('@') else { return false };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && t.chars().all(|c| c.is_ascii_alphanumeric() || "@._%+-".contains(c))
}

fn is_color(t: &str) -> bool {
    let lower = t.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit());
    }
    ["rgb(", "rgba(", "hsl(", "hsla("]
        .iter()
        .any(|p| lower.starts_with(p) && lower.ends_with(')') && lower.len() < 40)
}

const SHELL_COMMANDS: &[&str] = &[
    "$ ", "cargo ", "npm ", "pnpm ", "yarn ", "npx ", "git ", "docker ", "kubectl ", "python ", "pip ",
    "go ", "cd ", "ls ", "curl ", "ssh ", "sudo ", "gradle ", "./", "winget ", "choco ",
];

const CODE_MARKERS: &[&str] = &[
    "fn ", "pub ", "function ", "const ", "let ", "var ", "def ", "class ", "import ", "export ", "return ",
    "public ", "private ", "#include", "package ", "SELECT ", "if (", "for (", "while (", "//", "#!", "</", "<div",
];

/// Heuristic: shell one-liners, or multi-line text where at least half the lines look like code.
fn looks_like_code(t: &str) -> bool {
    let lines: Vec<&str> = t.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    match lines.len() {
        0 => false,
        1 => SHELL_COMMANDS.iter().any(|c| lines[0].starts_with(c)),
        n => {
            let codey = lines
                .iter()
                .filter(|l| {
                    l.ends_with(';') || l.ends_with('{') || l.ends_with('}')
                        || CODE_MARKERS.iter().any(|m| l.starts_with(m))
                })
                .count();
            codey * 2 >= n
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        assert_eq!(classify_text("https://v2.tauri.app/plugin/clipboard/"), Kind::Link);
        assert_eq!(classify_text("  www.example.com \n"), Kind::Link);
        assert_eq!(classify_text("http://localhost:1420"), Kind::Link);
        assert_eq!(classify_text("https://a.com 참고"), Kind::Text);
    }

    #[test]
    fn emails() {
        assert_eq!(classify_text("hello@example.com"), Kind::Email);
        assert_eq!(classify_text("a@b"), Kind::Text);
        assert_eq!(classify_text("@mention"), Kind::Text);
    }

    #[test]
    fn colors() {
        assert_eq!(classify_text("#4F7CFF"), Kind::Color);
        assert_eq!(classify_text("#fff"), Kind::Color);
        assert_eq!(classify_text("rgb(10, 20, 30)"), Kind::Color);
        assert_eq!(classify_text("#12345"), Kind::Text);
        assert_eq!(classify_text("#태그"), Kind::Text);
    }

    #[test]
    fn code() {
        assert_eq!(classify_text("cargo tauri build --target x86_64-pc-windows-msvc"), Kind::Code);
        assert_eq!(classify_text("fn main() {\n    println!(\"hi\");\n}"), Kind::Code);
        assert_eq!(classify_text("const a = 1;\nconst b = 2;"), Kind::Code);
    }

    #[test]
    fn prose() {
        assert_eq!(classify_text("회의록 초안 — 3분기 로드맵 리뷰 결과를 공유드립니다."), Kind::Text);
        assert_eq!(classify_text("서울특별시 강남구 테헤란로 123, 7층"), Kind::Text);
        assert_eq!(classify_text("안녕하세요.\n오늘 회의는 3시입니다.\n감사합니다."), Kind::Text);
    }
}
