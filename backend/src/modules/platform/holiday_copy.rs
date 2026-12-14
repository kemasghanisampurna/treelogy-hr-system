//! The H-1 holiday e-mail of `src/lib/holiday-copy.ts`, word for word.
//!
//! One e-mail per employee the morning before each holiday: a practical
//! reminder ("tomorrow you do not come in") plus a greeting fitting the day.
//! Every text is framed as "tomorrow". A religious holiday reaches only the
//! employees of that religion: they are the ones who are off.
//!
//! The tables at the bottom are generated from the Next.js file (each
//! template's `match` keywords and texts; `{name}` stands for the holiday's
//! name), so the wording cannot drift.

use std::fmt::Write as _;

/// A text that is fixed, or contains the holiday's name at `{name}`.
#[derive(Clone, Copy)]
pub(super) enum Text {
    /// Used as is.
    Plain(&'static str),
    /// `{name}` is replaced by the holiday's name.
    Name(&'static str),
}

impl Text {
    /// The text for one holiday.
    ///
    /// # Arguments
    ///
    /// * `name` - The holiday's name.
    ///
    /// # Returns
    ///
    /// The finished text.
    fn render(self, name: &str) -> String {
        match self {
            Self::Plain(text) => text.to_owned(),
            Self::Name(text) => text.replace("{name}", name),
        }
    }
}

/// The wording of one holiday template.
pub(super) struct Wording {
    /// E-mail subject.
    subject: Text,
    /// Heading inside the e-mail.
    heading: Text,
    /// The paragraphs, plain text.
    paragraphs: &'static [Text],
}

/// A finished H-1 e-mail (before the greeting by name).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct HolidayEmail {
    /// Subject line.
    pub(super) subject: String,
    /// Small line above the heading.
    pub(super) intro: String,
    /// The opening reminder: "besok, Senin …, libur …".
    pub(super) reminder: String,
    /// Heading.
    pub(super) heading: String,
    /// Paragraphs, plain text.
    pub(super) paragraphs: Vec<String>,
}

/// Escapes `&`, `<` and `>` for HTML, as `esc()` of the Next.js file.
///
/// # Arguments
///
/// * `text` - Plain text.
///
/// # Returns
///
/// The escaped text.
fn esc(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The first name for the greeting ("rekan" when there is none).
///
/// # Arguments
///
/// * `full_name` - The employee's full name.
///
/// # Returns
///
/// The first word of the name.
pub(super) fn first_name(full_name: &str) -> String {
    full_name.split_whitespace().next().unwrap_or("rekan").to_owned()
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
///
/// # Arguments
///
/// * `year`, `month`, `day` - The date.
///
/// # Returns
///
/// The day number.
pub(super) fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// "Senin, 25 Agustus 2026" for a `YYYY-MM-DD` date, as `tanggalPanjang()`.
///
/// # Arguments
///
/// * `date` - The date, `YYYY-MM-DD`.
///
/// # Returns
///
/// The long Indonesian date, or the input when it is not a date.
pub(super) fn long_date(date: &str) -> String {
    const DAYS: [&str; 7] = ["Kamis", "Jumat", "Sabtu", "Minggu", "Senin", "Selasa", "Rabu"];
    const MONTHS: [&str; 12] = [
        "Januari",
        "Februari",
        "Maret",
        "April",
        "Mei",
        "Juni",
        "Juli",
        "Agustus",
        "September",
        "Oktober",
        "November",
        "Desember",
    ];
    let mut parts = date.splitn(3, '-').map(str::parse::<i64>);
    let (Some(Ok(year)), Some(Ok(month)), Some(Ok(day))) = (parts.next(), parts.next(), parts.next()) else {
        return date.to_owned();
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return date.to_owned();
    }
    // 1970-01-01 was a Thursday.
    let weekday = days_from_civil(year, month, day).rem_euclid(7);
    let month_name = usize::try_from(month - 1)
        .ok()
        .and_then(|i| MONTHS.get(i))
        .copied()
        .unwrap_or_default();
    let day_name = usize::try_from(weekday)
        .ok()
        .and_then(|i| DAYS.get(i))
        .copied()
        .unwrap_or_default();
    format!("{day_name}, {day} {month_name} {year}")
}

/// The H-1 e-mail for one holiday, as `holidayCopy()`: always something worth sending.
///
/// # Arguments
///
/// * `name` - The holiday's name.
/// * `date` - Its date, `YYYY-MM-DD`.
/// * `kind` - `public` or `religious`.
/// * `religion` - For a religious holiday, whose it is.
///
/// # Returns
///
/// The e-mail's wording.
pub(super) fn holiday_copy(name: &str, date: &str, kind: &str, religion: Option<&str>) -> HolidayEmail {
    let name = name.trim();
    let key = name.to_lowercase();
    let when = long_date(date);
    let intro = "Pengingat hari libur · dikirim H-1".to_owned();
    let reminder = if kind == "religious" {
        format!("Pengingat kecil: besok, {when}, kamu libur untuk {name}.")
    } else {
        format!("Pengingat kecil: besok, {when}, kantor libur — {name}.")
    };
    let build = |copy: &Wording| HolidayEmail {
        subject: copy.subject.render(name),
        intro: intro.clone(),
        reminder: reminder.clone(),
        heading: copy.heading.render(name),
        paragraphs: copy.paragraphs.iter().map(|p| p.render(name)).collect(),
    };
    if let Some((_, copy)) = TEMPLATES.iter().find(|(keys, _)| keys.iter().any(|k| key.contains(k))) {
        return build(copy);
    }
    if kind == "religious" {
        if let Some((_, copy)) = RELIGIOUS.iter().find(|(r, _)| Some(*r) == religion) {
            return build(copy);
        }
    }
    HolidayEmail {
        subject: format!("Besok libur: {name} 🌿"),
        intro,
        reminder,
        heading: "Besok waktunya menepi sebentar".to_owned(),
        paragraphs: vec![
            "Pakai harinya untuk hal yang membuatmu segar kembali: keluarga, hobi, atau sekadar tidur siang yang layak."
                .to_owned(),
            "Selamat menyambut hari liburmu. 🌿".to_owned(),
        ],
    }
}

/// The finished HTML, as `holidayEmailHtml()`.
///
/// # Arguments
///
/// * `copy` - The holiday's wording.
/// * `recipient` - The employee's full name.
///
/// # Returns
///
/// The HTML body.
pub(super) fn holiday_html(copy: &HolidayEmail, recipient: &str) -> String {
    let greeting = esc(&first_name(recipient));
    let body = copy.paragraphs.iter().fold(String::new(), |mut html, p| {
        let _ = write!(
            html,
            r#"<p style="margin:0 0 14px;font-size:14px;line-height:1.7;color:#374151">{}</p>"#,
            esc(p)
        );
        html
    });
    format!(
        r#"
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2421">
    <h2 style="margin:0 0 4px;font-size:20px;color:#2f5a2f">Treelogy Workspace</h2>
    <p style="margin:0 0 20px;color:#6b7280;font-size:14px">{intro}</p>
    <h3 style="margin:0 0 14px;font-size:17px;line-height:1.4">{heading}</h3>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.7;color:#374151">Halo {greeting},</p>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.7;color:#374151;background:#eef3ee;border-radius:12px;padding:12px 14px">{reminder}</p>
    {body}
    <p style="margin:20px 0 0;font-size:14px;line-height:1.7;color:#374151">Salam hangat,<br/><strong style="color:#2f5a2f">Keluarga Treelogy</strong> 🌿</p>
    <p style="margin:24px 0 0;color:#9ca3af;font-size:12px">© Treelogy · Premium Organic Moringa</p>
  </div>"#,
        intro = esc(&copy.intro),
        heading = esc(&copy.heading),
        reminder = esc(&copy.reminder),
    )
}

/// The plain-text version, as `holidayEmailText()`.
///
/// # Arguments
///
/// * `copy` - The holiday's wording.
/// * `recipient` - The employee's full name.
///
/// # Returns
///
/// The text body.
pub(super) fn holiday_text(copy: &HolidayEmail, recipient: &str) -> String {
    let mut lines = vec![
        format!("Halo {},", first_name(recipient)),
        String::new(),
        copy.reminder.clone(),
        String::new(),
    ];
    lines.extend(copy.paragraphs.iter().cloned());
    lines.extend([
        String::new(),
        "Salam hangat,".to_owned(),
        "Keluarga Treelogy 🌿".to_owned(),
    ]);
    lines.join("\n")
}

// ---- Generated from src/lib/holiday-copy.ts (order = priority) ----------------

/// Templates by keywords in the holiday's lower-cased name; the first match wins.
pub(super) static TEMPLATES: &[(&[&str], Wording)] = &[
    (
        &["kemerdekaan", "proklamasi", "17 agustus"],
        Wording {
            subject: Text::Plain("Besok libur — Dirgahayu Republik Indonesia! 🇮🇩"),
            heading: Text::Plain("Besok kita merayakan kemerdekaan. Merdeka!"),
            paragraphs: &[
                Text::Plain(
                    "Besok bendera dikibarkan untuk negeri yang sama-sama kita tinggali dan kita banggakan — dan kamu bebas merayakannya tanpa memikirkan pekerjaan.",
                ),
                Text::Plain(
                    "Dari kebun kelor sampai meja packing, semua yang kita kerjakan di Treelogy adalah bagian kecil dari Indonesia yang terus tumbuh. Terima kasih sudah jadi bagian dari perjalanan itu.",
                ),
                Text::Plain(
                    "Mau ikut lomba di kampung, kumpul keluarga, atau sekadar rebahan sambil dengar lagu kebangsaan — semuanya sah. Selamat menyambut hari kemerdekaan! 🇮🇩",
                ),
            ],
        },
    ),
    (
        &["idul fitri", "lebaran"],
        Wording {
            subject: Text::Plain("Besok Idul Fitri 🌙✨ — selamat merayakan!"),
            heading: Text::Plain("Besok hari kemenangan tiba. Selamat Idul Fitri!"),
            paragraphs: &[
                Text::Plain(
                    "Setelah sebulan penuh menahan diri, besok hari kemenangan itu datang. Taqabbalallahu minna wa minkum — selamat Hari Raya Idul Fitri, mohon maaf lahir dan batin.",
                ),
                Text::Plain(
                    "Kalau selama setahun ini ada tutur atau tingkah dari kami yang kurang berkenan, dengan tulus kami mohon dimaafkan. Semoga silaturahmi besok menghangatkan hatimu.",
                ),
                Text::Plain(
                    "Nikmati ketupat, opor, dan pelukan orang-orang tersayang. Sampai jumpa lagi dengan hati yang baru. ✨",
                ),
            ],
        },
    ),
    (
        &["idul adha", "kurban", "qurban"],
        Wording {
            subject: Text::Plain("Besok Idul Adha 🐐 — selamat merayakan!"),
            heading: Text::Plain("Besok Hari Raya Idul Adha"),
            paragraphs: &[
                Text::Plain(
                    "Besok kita diingatkan tentang keikhlasan dan berbagi — dua hal yang membuat rezeki terasa lebih berarti ketika sampai juga ke tangan orang lain.",
                ),
                Text::Plain(
                    "Semoga semangat berkurban membawa keberkahan untukmu dan keluargamu — dan satenya cukup untuk semua. 😄",
                ),
                Text::Plain("Selamat menyambut hari raya, selamat beristirahat besok."),
            ],
        },
    ),
    (
        &["maulid"],
        Wording {
            subject: Text::Plain("Besok libur Maulid Nabi Muhammad SAW 🌙"),
            heading: Text::Plain("Besok kita memperingati Maulid Nabi Muhammad SAW"),
            paragraphs: &[
                Text::Plain(
                    "Besok kita mengenang kelahiran sosok yang paling banyak diteladani sepanjang sejarah — dalam kejujurannya, kesabarannya, dan kelembutannya kepada sesama.",
                ),
                Text::Plain(
                    "Semoga sedikit dari teladan itu ikut hidup dalam keseharian kita: di rumah, di kebun, di pabrik, dan di setiap urusan dengan orang lain.",
                ),
                Text::Plain(
                    "Rencanakan besokmu dengan tenang — tidak ada alarm kerja, hanya waktu bersama orang-orang terdekat. 🌙",
                ),
            ],
        },
    ),
    (
        &["isra", "mikraj", "mi'raj"],
        Wording {
            subject: Text::Plain("Besok libur Isra Mikraj 🌌"),
            heading: Text::Plain("Besok kita memperingati Isra Mikraj"),
            paragraphs: &[
                Text::Plain(
                    "Peristiwa yang diperingati besok adalah pengingat bahwa dalam perjalanan yang paling berat sekalipun selalu ada pertolongan dan arah pulang.",
                ),
                Text::Plain(
                    "Semoga liburmu besok memberi waktu untuk menenangkan pikiran dan menyegarkan niat — hal yang jarang sempat dilakukan di hari kerja.",
                ),
                Text::Plain("Selamat menyambut harinya. 🌌"),
            ],
        },
    ),
    (
        &["tahun baru islam", "muharram", "hijriah", "hijriyah"],
        Wording {
            subject: Text::Plain("Besok Tahun Baru Islam 🌙"),
            heading: Text::Plain("Besok kita menyambut Tahun Baru Hijriah"),
            paragraphs: &[
                Text::Plain(
                    "Tahun baru hijriah dimulai dari sebuah perjalanan hijrah — meninggalkan yang lama menuju yang lebih baik. Semoga tahun yang datang membawa versi terbaik dari kita masing-masing.",
                ),
                Text::Plain(
                    "Terima kasih untuk setahun kebersamaan yang sudah lewat, dan selamat menyambut lembaran baru besok.",
                ),
                Text::Plain("Selamat beristirahat. 🌙"),
            ],
        },
    ),
    (
        &["nyepi", "saka"],
        Wording {
            subject: Text::Plain("Besok Nyepi 🌺 — rahajeng, dan bersiaplah dari hari ini"),
            heading: Text::Plain("Besok Bali hening — Rahajeng Rahina Nyepi"),
            paragraphs: &[
                Text::Plain(
                    "Besok seluruh Bali berhenti: tanpa bepergian, tanpa keramaian, tanpa cahaya. Siapkan keperluanmu hari ini — belanja, isi daya, dan semua urusan luar rumah — karena begitu matahari terbit, pulau ini benar-benar diam.",
                ),
                Text::Plain(
                    "Dalam senyap itu ada kesempatan langka untuk berhenti dan mendengar diri sendiri. Semoga catur brata penyepian membawa kejernihan untukmu dan keluarga, dan tahun baru Saka membuka lembaran yang lebih terang.",
                ),
                Text::Plain("Rahajeng rahina Nyepi. 🌺"),
            ],
        },
    ),
    (
        &["galungan"],
        Wording {
            subject: Text::Plain("Besok Galungan 🎋 — Rahajeng!"),
            heading: Text::Plain("Besok Rahina Galungan"),
            paragraphs: &[
                Text::Plain(
                    "Penjor sudah berdiri di sepanjang jalan — besok hari kemenangan dharma atas adharma dirayakan. Rahajeng Rahina Galungan untukmu dan keluarga.",
                ),
                Text::Plain("Semoga kebaikan yang dirayakan besok ikut menetap di rumah, di banjar, dan di hati."),
                Text::Plain("Selamat menyiapkan sembahyang dan berkumpul bersama keluarga. 🎋"),
            ],
        },
    ),
    (
        &["kuningan"],
        Wording {
            subject: Text::Plain("Besok Kuningan 💛 — Rahajeng!"),
            heading: Text::Plain("Besok Rahina Kuningan"),
            paragraphs: &[
                Text::Plain(
                    "Rangkaian Galungan ditutup besok dengan Kuningan — ucapan terima kasih dan penghormatan kepada leluhur atas berkah yang mengalir sampai hari ini.",
                ),
                Text::Plain(
                    "Semoga nasi kuning di tebog besok pagi membawa kemakmuran dan perlindungan untukmu sekeluarga.",
                ),
                Text::Plain("Rahajeng rahina Kuningan. 💛"),
            ],
        },
    ),
    (
        &["waisak", "vesak"],
        Wording {
            subject: Text::Plain("Besok Waisak 🪷 — selamat merayakan"),
            heading: Text::Plain("Besok Hari Trisuci Waisak"),
            paragraphs: &[
                Text::Plain(
                    "Besok memperingati tiga peristiwa suci dalam satu purnama: kelahiran, pencerahan, dan wafatnya Sang Buddha.",
                ),
                Text::Plain(
                    "Semoga ketenangan dan welas asih yang diajarkan-Nya menyertai langkahmu — besok dan seterusnya.",
                ),
                Text::Plain("Sabbe sattā bhavantu sukhitattā — semoga semua makhluk berbahagia. 🪷"),
            ],
        },
    ),
    (
        &["natal"],
        Wording {
            subject: Text::Plain("Besok Natal 🎄 — selamat merayakan!"),
            heading: Text::Plain("Besok Hari Natal!"),
            paragraphs: &[
                Text::Plain(
                    "Damai di bumi, damai di hati. Besok saatnya merayakan Natal bersama orang-orang yang kamu kasihi — tanpa satu pun urusan kantor.",
                ),
                Text::Plain(
                    "Semoga sukacita dan terang Natal menghangatkan rumahmu, dan kasih yang dirayakan besok terbawa jauh melewati bulan Desember.",
                ),
                Text::Plain("Selamat menyiapkan pohon, kado, dan kue-kuenya. 🎄"),
            ],
        },
    ),
    (
        &["kenaikan isa", "kenaikan yesus", "kenaikan tuhan"],
        Wording {
            subject: Text::Plain("Besok libur Kenaikan Isa Almasih ✝️"),
            heading: Text::Plain("Besok kita memperingati Kenaikan Isa Almasih"),
            paragraphs: &[
                Text::Plain(
                    "Semoga peringatan besok menguatkan iman dan pengharapanmu, serta membawa damai bagi keluargamu.",
                ),
                Text::Plain("Nikmati liburmu besok dengan orang-orang terdekat. Tuhan memberkati. ✝️"),
            ],
        },
    ),
    (
        &["wafat isa", "jumat agung", "paskah"],
        Wording {
            subject: Text::Plain("Besok libur Jumat Agung ✝️"),
            heading: Text::Plain("Besok kita memperingati Wafat Isa Almasih"),
            paragraphs: &[
                Text::Plain(
                    "Besok adalah hari perenungan tentang kasih yang rela berkorban — kasih yang paling besar dari semuanya.",
                ),
                Text::Plain(
                    "Semoga keheningannya membawa damai di hatimu dan keluargamu, menyongsong sukacita Paskah.",
                ),
                Text::Plain("Selamat beribadah. ✝️"),
            ],
        },
    ),
    (
        &["imlek", "tahun baru cina", "sincia"],
        Wording {
            subject: Text::Plain("Besok Imlek 🧧 — Gong Xi Fa Cai!"),
            heading: Text::Plain("Besok Tahun Baru Imlek — Gong Xi Fa Cai!"),
            paragraphs: &[
                Text::Plain(
                    "Besok tahun baru dimulai! Semoga membawa hoki, kesehatan, dan rezeki yang mengalir deras untukmu sekeluarga.",
                ),
                Text::Plain(
                    "Siapkan kue keranjang, jeruk mandarin, dan amplop merahnya — dan semoga yang dinanti-nanti tahun ini benar-benar datang.",
                ),
                Text::Plain("Gong xi fa cai, wan shi ru yi! 🧧"),
            ],
        },
    ),
    (
        &["tahun baru"],
        Wording {
            subject: Text::Plain("Besok libur Tahun Baru! 🎆"),
            heading: Text::Plain("Besok lembaran baru dibuka"),
            paragraphs: &[
                Text::Plain(
                    "Terima kasih untuk semua kerja keras, tawa, dan kebersamaan sepanjang tahun ini — kamu bagian penting dari semuanya.",
                ),
                Text::Plain(
                    "Apa pun resolusimu untuk tahun depan (atau kalau belum sempat bikin, itu juga sah), semoga tahun yang baru baik kepadamu.",
                ),
                Text::Plain("Selamat menutup tahun malam ini, dan selamat beristirahat besok. 🎆"),
            ],
        },
    ),
    (
        &["buruh", "pekerja"],
        Wording {
            subject: Text::Plain("Besok Hari Buruh — besok tentang kamu 💪"),
            heading: Text::Plain("Besok Hari Buruh Internasional"),
            paragraphs: &[
                Text::Plain(
                    "Besok dunia berhenti sejenak untuk merayakan orang-orang yang menggerakkannya — dan itu termasuk kamu.",
                ),
                Text::Plain(
                    "Semua yang tumbuh di Treelogy tumbuh karena tangan-tangan yang bekerja setiap hari: di kebun, di pabrik, dan di balik layar. Terima kasih, sungguh.",
                ),
                Text::Plain("Besok kerjaanmu satu saja: istirahat. 💪"),
            ],
        },
    ),
    (
        &["pancasila"],
        Wording {
            subject: Text::Plain("Besok libur Hari Lahir Pancasila 🦅"),
            heading: Text::Plain("Besok Hari Lahir Pancasila"),
            paragraphs: &[
                Text::Plain(
                    "Lima sila yang lahir di tanggal itu menjadi rumah bagi kita semua — yang berbeda keyakinan, suku, dan bahasa, tapi bekerja di ladang yang sama.",
                ),
                Text::Plain(
                    "Di Treelogy, keberagaman itu bukan slogan; ia terasa di setiap ruangan. Semoga terus begitu.",
                ),
                Text::Plain("Selamat menikmati liburmu besok. 🦅"),
            ],
        },
    ),
    (
        &["cuti bersama"],
        Wording {
            subject: Text::Plain("Besok cuti bersama — siap-siap santai 🌿"),
            heading: Text::Name("Besok {name}"),
            paragraphs: &[
                Text::Plain(
                    "Besok kantor ikut hening: cuti bersama. Tidak ada rapat, tidak ada tenggat, tidak ada notifikasi yang perlu dibalas.",
                ),
                Text::Plain(
                    "Pakai harinya untuk hal-hal yang sering kalah oleh kesibukan — tidur cukup, masakan rumah, atau jalan pagi yang tidak terburu-buru.",
                ),
                Text::Plain("Selamat menyambut hari santaimu. 🌿"),
            ],
        },
    ),
];

/// Generic greetings per religion, for a religious holiday without its own template.
pub(super) static RELIGIOUS: &[(&str, Wording)] = &[
    (
        "islam",
        Wording {
            subject: Text::Name("Besok libur {name} 🌙"),
            heading: Text::Name("Besok kita memperingati {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa keberkahan dan kedamaian untukmu dan keluargamu."),
                Text::Plain("Nikmati liburmu bersama orang-orang terdekat. 🌙"),
            ],
        },
    ),
    (
        "kristen",
        Wording {
            subject: Text::Name("Besok libur {name} ✝️"),
            heading: Text::Name("Besok kita merayakan {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa damai sejahtera dan sukacita bagi kamu dan keluargamu."),
                Text::Plain("Selamat beribadah. Tuhan memberkati. ✝️"),
            ],
        },
    ),
    (
        "katolik",
        Wording {
            subject: Text::Name("Besok libur {name} ✝️"),
            heading: Text::Name("Besok kita merayakan {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa damai sejahtera dan berkat bagi kamu dan keluargamu."),
                Text::Plain("Selamat beribadah. Tuhan memberkati. ✝️"),
            ],
        },
    ),
    (
        "hindu",
        Wording {
            subject: Text::Name("Besok {name} 🌺 — Rahajeng!"),
            heading: Text::Name("Besok Hari Raya {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa kedamaian, keseimbangan, dan kebahagiaan untukmu sekeluarga."),
                Text::Plain("Selamat menyiapkan sembahyang. 🌺"),
            ],
        },
    ),
    (
        "buddha",
        Wording {
            subject: Text::Name("Besok libur {name} 🪷"),
            heading: Text::Name("Besok kita merayakan {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa ketenangan dan kebahagiaan bagi kamu dan keluargamu."),
                Text::Plain("Semoga semua makhluk berbahagia. 🪷"),
            ],
        },
    ),
    (
        "konghucu",
        Wording {
            subject: Text::Name("Besok libur {name} 🏮"),
            heading: Text::Name("Besok kita merayakan {name}"),
            paragraphs: &[
                Text::Name("Semoga {name} besok membawa harmoni dan keberuntungan untukmu sekeluarga."),
                Text::Plain("Selamat merayakan bersama keluarga. 🏮"),
            ],
        },
    ),
];

#[cfg(test)]
mod tests {
    use super::*;

    /// Dates read as the Next.js app (Intl id-ID, WITA) prints them.
    #[test]
    fn long_dates() {
        assert_eq!(long_date("2026-12-25"), "Jumat, 25 Desember 2026");
        assert_eq!(long_date("2026-08-17"), "Senin, 17 Agustus 2026");
        assert_eq!(long_date("2027-01-01"), "Jumat, 1 Januari 2027");
        assert_eq!(long_date("2026-03-19"), "Kamis, 19 Maret 2026");
    }

    /// "Tahun Baru Islam" must not get the New Year's fireworks; unknown names fall back.
    #[test]
    fn template_choice() {
        let islam = holiday_copy("Tahun Baru Islam 1448 H", "2026-06-16", "religious", Some("islam"));
        assert_eq!(islam.subject, "Besok Tahun Baru Islam 🌙");
        let cuti = holiday_copy("Cuti Bersama Natal", "2026-12-24", "public", None);
        assert_eq!(cuti.subject, "Besok Natal 🎄 — selamat merayakan!");
        let siwa = holiday_copy("Siwaratri", "2027-01-06", "religious", Some("hindu"));
        assert_eq!(siwa.subject, "Besok Siwaratri 🌺 — Rahajeng!");
        assert_eq!(
            siwa.reminder,
            "Pengingat kecil: besok, Rabu, 6 Januari 2027, kamu libur untuk Siwaratri."
        );
        let other = holiday_copy("Hari Jadi", "2026-12-25", "public", None);
        assert_eq!(other.subject, "Besok libur: Hari Jadi 🌿");
        assert_eq!(first_name("  Komang Yusa "), "Komang");
        assert!(holiday_text(&other, "").starts_with("Halo rekan,\n\n"));
    }
}
