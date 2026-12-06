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
