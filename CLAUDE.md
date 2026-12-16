# CLAUDE.md

## Wajib: skill mattpocock untuk setiap pekerjaan coding

Repo ini memakai skill dari https://github.com/mattpocock/skills, terpasang di `.claude/skills/` (commit terkunci di `.claude/skills/mattpocock-skills.lock.json`). Setiap sesi yang menulis atau mengubah kode di repo ini mengikuti alur berikut, apa pun sesinya:

1. **Selaraskan dulu.** Kalau kebutuhan belum jelas, pakai skill `grilling` (atau ikuti `grill-with-docs`) dan catat istilah baru lewat `domain-modeling` ke `GLOSSARY.md`, keputusan ke `docs/adr/`.
2. **Spec.** Ikuti `.claude/skills/to-spec/SKILL.md`: tulis spec ke `.scratch/<fitur>/spec.md`.
3. **Tiket.** Ikuti `.claude/skills/to-tickets/SKILL.md`: satu file per tiket di `.scratch/<fitur>/issues/NN-<slug>.md`, irisan vertikal.
4. **Implementasi.** Ikuti `.claude/skills/implement/SKILL.md`: pakai skill `tdd` di seam yang sudah disepakati (merah dulu, baru hijau), typecheck dan tes rutin, suite penuh di akhir, commit.
5. **Review.** Pakai skill `code-review` untuk semua commit sesi itu, perbaiki, commit lagi.

Bug sulit: skill `diagnosing-bugs`. Desain modul: `codebase-design`. Deskripsi PR: `pr`. Skill yang ditandai `disable-model-invocation` (to-spec, to-tickets, implement, grill-with-docs, dll.) tetap diikuti dengan membaca `SKILL.md`-nya, bukan dilewati.

Perintah SuperClaude (`/sc:*`) boleh dipakai berdampingan, tapi tidak menggantikan alur di atas.

## Agent skills

### Issue tracker

Issue dan spec disimpan sebagai file markdown lokal di `.scratch/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Label default (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` di root repo. See `docs/agents/domain.md`.
