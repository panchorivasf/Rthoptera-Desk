# Rthoptera Desk

Desktop app for insect bioacoustics analysis, based on the Rthoptera package.

## Download

Go to the [Releases](https://github.com/panchorivasf/Rthoptera-Desk/releases) page and download the installer for your operating system:

| OS | File to download |
|---|---|
| Windows | `.msi` or `.exe` (NSIS installer) |
| macOS (Apple Silicon) | `.dmg` labeled `aarch64` |
| macOS (Intel) | `.dmg` labeled `x86_64` |
| Linux | `.deb` (Debian/Ubuntu) or `.AppImage` (universal) |

### Which macOS file do I need?
- **Apple Silicon** (M1, M2, M3, M4): download the `aarch64` `.dmg`
- **Intel Mac**: download the `x86_64` `.dmg`

If you're unsure, click the Apple menu → **About This Mac**. If it says "Apple M..." you have Apple Silicon; if it lists an Intel processor, download the `x86_64` version.

## Documentation

Read the [User Manual (PDF)](Rthoptera_Desk_User_Manual_v0.9.13.pdf). It is also attached to each release.

## About

Rthoptera Desk is a cross-platform desktop application for analyzing insect sounds. It is built with [Tauri](https://tauri.app).

It works with two companion tools:
[Rthoptera Field](https://github.com/panchorivasf/rthoptera-field), the phone app that records
the metadata of each recording in the field (also for a Sound Devices MixPre over Bluetooth),
and [Rthoptera File Explorer](https://github.com/panchorivasf/rthoptera-file-explorer), which
pairs those records with the recorder's audio files and exports them. Desk reads their records
and writes their metadata into every exported table (manual, section 5.4).

## Citation

If you use Rthoptera Desk in published work, please cite the Rthoptera paper:

> Rivas, F., Brizio, C., Buzzetti, F. M., & Pijanowski, B. (2025). Rthoptera: Standardised insect bioacoustics in R. *Methods in Ecology and Evolution*, 16(6), 1084–1094. https://doi.org/10.1111/2041-210X.70045

Rthoptera Desk is the desktop counterpart to the Rthoptera R package described
there, and the temporal and spectral measurements and acoustic metrics it
reports are the ones defined in that paper.

If you also want to cite the software itself, for example to state which version
you used:

> Rivas, F. (2026). *Rthoptera Desk* (Version 0.8.0) [Computer software]. https://github.com/panchorivasf/Rthoptera-Desk

GitHub's **Cite this repository** button (top right of this page) generates APA
and BibTeX for the software from [`CITATION.cff`](CITATION.cff).

Work using the **Auto-coded Oscillogram** should also cite the method it
implements:

> Brizio, C. (2023). Colour Enhanced Time/Pressure Envelope (CETPE), a novel on-screen rendering of digital sound. *Rivista Italiana di Acustica*, 48(2), 63–71.

## License

[PolyForm Noncommercial License 1.0.0](LICENSE.md).

Free to use, modify and share for any noncommercial purpose. Use by charitable
organizations, educational institutions, public research organizations, public
safety or health organizations, environmental protection organizations and
government institutions counts as noncommercial **regardless of the source of
their funding** — so university and agency research use is covered, including
where that research is industry-funded.

Commercial use requires a separate licence; open an issue or get in touch.

Note that this is a source-available, not an open-source, licence: the
noncommercial restriction means it is not OSI-approved, and the software cannot
be redistributed through channels that require an open-source licence.
