# Rthoptera Desk 0.9.13

## Crest factor within each echeme

- Three new columns on the **Motifs** sheet of Temporal Analysis, from the `crest_db` of the
  motif's pulses:
  - `crest_sd_db`: their standard deviation, in dB;
  - `crest_range_db`: highest minus lowest crest;
  - `crest_trend_db`: the fitted change from the first pulse to the last (least squares against
    pulse position scaled 0–1, so motifs of different lengths compare). Positive = the pulses
    become more impulsive through the motif.
- Empty for motifs of fewer than 4 pulses. Recompute and export again to add them to existing
  recordings. Summary Analysis offers them as Motifs variables; they are not temperature-adjusted
  and not in the suggested set.
- Crest factor depends on filtering, MP3, analog tape and clipping, so compare absolute
  `crest_db` values only between recordings made and processed alike. The within-motif columns
  are less affected. The manual (section 7) explains this.

# Rthoptera Desk 0.9.12

## Summary Analysis: no more empty observations

- **Fixed:** an observation with no value for any ticked variable was filled with the mean of
  every variable. It sat exactly at the centre of the PCA (2D and 3D) and was counted in every
  result. It is now left out of the PCA, the variable ranking, **Drop near-duplicates**,
  **PERMANOVA**, **clustering**, the **leave-one-out test** and the **species profiles**, and
  the status line names it with its species. Results that included such observations differ from
  those of earlier versions.
- **New warning:** with observations by specimen, a recording whose sheets carry different
  Specimen IDs (for example `CHOTAT_01` in Pulses and `CHATAT_N1` in Motifs) is split into
  several observations, some without the ticked variables. Summary Analysis now lists each such
  recording and its IDs. Correct them on the file cards in Summarize, or in the tables.

# Rthoptera Desk 0.9.11

## Spectral Analysis and Temporal Analysis now agree

- **Same method in both modules.** Spectral Analysis now measures with a window of exactly
  1/resolution, zero-padded 4×, as Temporal Analysis does, instead of the next power-of-two FFT.
  The same span at the same resolution gives the same numbers in both modules (for example
  `q_20db`). Spectral Analysis results differ from those of earlier versions.
- **Measure res. follows Temporal Analysis.** With **Follow Temporal Analysis** ticked (the
  default), pulse and motif selections sent from Temporal Analysis are measured at their own
  level's resolution, and other selections at the resolution of the level chosen under
  **Apply as**. Untick it to type a resolution that measures every selection. The new column
  `spec_level` says which setting measured each row.

## Column names

- Spectral Analysis uses the column names, and the column order, of Temporal Analysis.
  `freq_min_khz` / `freq_max_khz` are now `freq_min_20db_khz` / `freq_max_20db_khz`, and the
  detection row number is `selection` (was `n`). Selection rows also report `spec_spread_khz`,
  `spec_skew`, `spec_kurt`, `spec_signal_ms`, `spec_res_hz` and `spec_bin_hz`.
- The recording metadata columns (source file, specimen, species, place, date, recorder…) are now
  on the right of every table in both modules, after the measurements.
- Scripts that read `freq_min_khz`, `freq_max_khz`, `n` or `measure_fft` from Spectral Analysis
  exports need updating.

## Settings saved with the results

- Temporal Analysis **Export All (Excel)** adds a **Parameters** sheet: every setting used
  (spectral resolutions, edge pad, peak detection, local floor, Amplitude Detector, grouping), the
  sample rate and the program version, as they were when the metrics were computed.
- The Spectral Analysis **Info** sheet records the resolution settings and `measure_res_mode`.
- Summarize ignores both sheets when merging workbooks.

## Temporal Analysis layout

- The tab scrolls as one page, so **Detection parameters** no longer shrinks to a sliver when the
  results appear.
- Detection parameters, **Envelope plot**, **Results** and **Selections** each have a
  **Show** / **Hide** bar. Folded, a line under the bar lists what the section holds; click it to
  open the section. Each section remembers whether it was left open, and Detection parameters is
  open the first time.
- The results table can be made taller by dragging its lower edge.

## Manual

- User Manual 0.9.11: what changed (section 1.3), the spectral method (sections 7.3 and 8.3) and
  the output columns (section 16).
