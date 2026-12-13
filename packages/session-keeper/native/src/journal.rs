use crate::protocol::{encode_jsonl, encode_metadata_json, Record, RecordData, MAX_FRAME_BYTES};
use anyhow::{bail, Context, Result};
use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::{FileExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

// Unflushed records stay in memory. The server replaces history with a
// screen snapshot (rebase), so most terminal output never reaches the disk.
// Flushes append to journal.jsonl; past SEGMENT_BYTES it is compressed into a
// checkpoint.
const SEGMENT_BYTES: u64 = 1024 * 1024;
const MAX_CHECKPOINTS: usize = 65_520;
const MAX_TAIL_RECORDS: usize = 65_536;
pub const SCREEN_FILE: &str = "screen.bin";

pub struct Journal {
    directory: PathBuf,
    active: File,
    active_bytes: u64,
    active_fence: u64,
    tail: Vec<u8>,
    offsets: Vec<(u64, u64, u64)>,
    archive_bytes: u64,
    checkpoints: Vec<(PathBuf, u64, u64)>,
    next_checkpoint: usize,
    pub base: u64,
    pub sequence: u64,
    pub limit_bytes: u64,
    #[cfg(test)]
    pub flushes: std::sync::Arc<std::sync::atomic::AtomicU64>,
}
impl Journal {
    pub fn new(directory: &Path, limit_bytes: u64) -> Result<Self> {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            if !matches!(
                entry.file_name().to_str(),
                Some("manifest.json" | "owner.log")
            ) || !entry.file_type()?.is_file()
            {
                bail!(
                    "Session storage is not fresh; refusing a new journal: {}",
                    entry.path().display()
                );
            }
        }
        let active = open_regular(
            &directory.join("journal.jsonl"),
            OpenOptions::new().read(true).write(true).create_new(true),
        )?;
        File::open(directory)?.sync_all()?;
        Ok(Self {
            directory: directory.into(),
            active,
            active_bytes: 0,
            active_fence: 0,
            tail: Vec::new(),
            offsets: Vec::new(),
            archive_bytes: 0,
            checkpoints: Vec::new(),
            next_checkpoint: 1,
            base: 0,
            sequence: 0,
            limit_bytes,
            #[cfg(test)]
            flushes: Default::default(),
        })
    }

    fn retained_bytes(&self) -> u64 {
        self.archive_bytes + self.active_bytes + self.tail.len() as u64
    }

    pub fn append(&mut self, data: RecordData, at: u64) -> Result<Record> {
        let record = Record {
            data,
            at,
            sequence: self.sequence + 1,
        };
        record.validate()?;
        let encoded = encode_jsonl(&record).context("Cannot encode journal record")?;
        let length = encoded.len() as u64;
        if self.tail.len() as u64 + length > SEGMENT_BYTES
            || self.offsets.len() >= MAX_TAIL_RECORDS
            || self.retained_bytes() + length > self.limit_bytes
        {
            self.flush()?;
            if self.retained_bytes() + length > self.limit_bytes {
                self.compact()?;
            }
        }
        if self.retained_bytes() + length > self.limit_bytes {
            bail!("Terminal journal quota reached ({} bytes). Increase TREEPORT_TERMINAL_JOURNAL_LIMIT_BYTES and restart Treeport to resume capture.", self.limit_bytes);
        }
        self.offsets
            .push((record.sequence, self.tail.len() as u64, record.at));
        self.tail.extend_from_slice(&encoded);
        self.sequence = record.sequence;
        if matches!(record.data, RecordData::Exit { .. }) {
            if let Err(error) = self.flush() {
                crate::diagnostics::report(format!(
                    "Cannot flush the terminal exit record: {error:#}"
                ));
            }
        }
        Ok(record)
    }

    // Wall-clock time of the oldest record that exists only in memory.
    pub fn unflushed_since(&self) -> Option<u64> {
        self.offsets.first().map(|(_, _, at)| *at)
    }

    // Makes the in-memory tail durable with one write and one sync. A failed
    // attempt keeps the tail in memory; its partial bytes sit past the
    // committed length and the retry overwrites them.
    pub fn flush(&mut self) -> Result<()> {
        if self.tail.is_empty() {
            return Ok(());
        }
        if self.active_bytes + self.tail.len() as u64 > SEGMENT_BYTES {
            self.compact()?;
        }
        let end = self.active_bytes + self.tail.len() as u64;
        self.active.write_all_at(&self.tail, self.active_bytes)?;
        if self.active.metadata()?.len() > end {
            self.active.set_len(end)?;
        }
        self.active.sync_data()?;
        self.active_bytes = end;
        self.active_fence = self.sequence;
        self.tail.clear();
        self.offsets.clear();
        #[cfg(test)]
        self.flushes
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    // Moves journal.jsonl into a compressed checkpoint. A crash after the
    // rename but before the truncate leaves duplicates that readers skip.
    fn compact(&mut self) -> Result<()> {
        if self.active_bytes == 0 {
            return Ok(());
        }
        if self.checkpoints.len() >= MAX_CHECKPOINTS {
            bail!("Terminal journal checkpoint index limit reached; close the terminal to release retained history");
        }
        let checkpoint = self
            .directory
            .join(format!("checkpoint-{:010}.gz", self.next_checkpoint));
        let temporary = checkpoint.with_extension("gz.tmp");
        let output = open_regular(
            &temporary,
            OpenOptions::new().write(true).create(true).truncate(true),
        )?;
        let mut contents = vec![0; self.active_bytes as usize];
        self.active.read_exact_at(&mut contents, 0)?;
        let mut zip = GzEncoder::new(output, Compression::default());
        zip.write_all(&contents)?;
        let output = zip.finish()?;
        let bytes = output.metadata()?.len();
        output.sync_all()?;
        drop(output);
        fs::rename(temporary, &checkpoint)?;
        File::open(&self.directory)?.sync_all()?;
        self.next_checkpoint += 1;
        self.checkpoints
            .push((checkpoint, self.active_fence, bytes));
        self.archive_bytes += bytes;
        self.active.set_len(0)?;
        self.active.sync_data()?;
        self.active_bytes = 0;
        Ok(())
    }

    // The server has durably written a screen snapshot covering every record
    // through `sequence`; history up to it is no longer needed for replay.
    pub fn rebase(&mut self, sequence: u64) -> Result<()> {
        if sequence < self.base || sequence > self.sequence {
            bail!("Screen snapshot fence is outside the journal");
        }
        let mut header = Vec::new();
        BufReader::new(open_regular(
            &self.directory.join(SCREEN_FILE),
            OpenOptions::new().read(true),
        )?)
        .take(64 * 1024)
        .read_until(b'\n', &mut header)?;
        #[derive(serde::Deserialize)]
        struct Header {
            sequence: u64,
        }
        if serde_json::from_slice::<Header>(&header)
            .context("Cannot read the screen snapshot header")?
            .sequence
            != sequence
        {
            bail!("Screen snapshot does not cover the requested fence");
        }
        self.base = sequence;
        let kept = self
            .offsets
            .partition_point(|(record, _, _)| *record <= sequence);
        let start = self
            .offsets
            .get(kept)
            .map_or(self.tail.len() as u64, |(_, offset, _)| *offset);
        self.tail.drain(..start as usize);
        self.offsets.drain(..kept);
        for entry in &mut self.offsets {
            entry.1 -= start;
        }
        if self.active_bytes > 0 && self.active_fence <= sequence {
            self.active.set_len(0)?;
            self.active_bytes = 0;
        }
        let covered = self
            .checkpoints
            .partition_point(|(_, fence, _)| *fence <= sequence);
        for (path, _, bytes) in self.checkpoints.drain(..covered) {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            self.archive_bytes -= bytes;
        }
        Ok(())
    }

    pub fn snapshot(&self, after: u64) -> Result<Snapshot> {
        if after < self.base {
            bail!("Terminal history before the screen snapshot was discarded");
        }
        if after > self.sequence {
            bail!("Snapshot fence exceeds the journal");
        }
        let first = self
            .checkpoints
            .partition_point(|(_, fence, _)| *fence <= after);
        let checkpoints = self.checkpoints[first..]
            .iter()
            .map(|(path, fence, _)| (path.clone(), *fence))
            .collect();
        let mut active = Vec::new();
        if self.active_fence > after {
            active.resize(self.active_bytes as usize, 0);
            self.active.read_exact_at(&mut active, 0)?;
        }
        let index = self
            .offsets
            .partition_point(|(sequence, _, _)| *sequence <= after);
        let start = self
            .offsets
            .get(index)
            .map_or(self.tail.len(), |(_, offset, _)| *offset as usize);
        active.extend_from_slice(&self.tail[start..]);
        Ok(Snapshot {
            checkpoints,
            active: (!active.is_empty()).then_some(active),
            fence: self.sequence,
            after,
            input: None,
            archive_fence: None,
            index: 0,
        })
    }
}

pub struct Snapshot {
    checkpoints: Vec<(PathBuf, u64)>,
    active: Option<Vec<u8>>,
    pub fence: u64,
    after: u64,
    input: Option<Box<dyn BufRead + Send>>,
    archive_fence: Option<u64>,
    index: usize,
}
impl Snapshot {
    pub fn next_record(&mut self) -> Result<Option<Record>> {
        loop {
            if self.input.is_none() {
                self.input = if let Some((path, fence)) = self.checkpoints.get(self.index) {
                    self.index += 1;
                    self.archive_fence = Some(*fence);
                    Some(Box::new(BufReader::new(MultiGzDecoder::new(open_regular(
                        path,
                        OpenOptions::new().read(true),
                    )?))))
                } else if let Some(active) = self.active.take() {
                    Some(Box::new(io::Cursor::new(active)))
                } else {
                    if self.after != self.fence {
                        bail!("Terminal journal does not reach its captured fence");
                    }
                    return Ok(None);
                };
            }
            let mut line = Vec::new();
            let count = self
                .input
                .as_mut()
                .unwrap()
                .take((MAX_FRAME_BYTES + 1) as u64)
                .read_until(b'\n', &mut line)?;
            if count == 0 {
                if self.archive_fence.take().is_some() {
                    bail!("Terminal checkpoint does not reach its captured fence");
                }
                self.input = None;
                continue;
            }
            if count > MAX_FRAME_BYTES || line.last() != Some(&b'\n') {
                bail!("Incomplete or oversized journal record");
            }
            let record: Record = serde_json::from_slice(&line)?;
            record.validate()?;
            if let Some(fence) = self.archive_fence {
                if record.sequence > fence {
                    bail!("Terminal checkpoint exceeds its captured fence");
                }
                if record.sequence == fence {
                    if !self.input.as_mut().unwrap().fill_buf()?.is_empty() {
                        bail!("Terminal checkpoint contains data beyond its captured fence");
                    }
                    self.input = None;
                    self.archive_fence = None;
                }
            }
            if record.sequence <= self.after {
                continue;
            }
            if record.sequence != self.after + 1 || record.sequence > self.fence {
                bail!("Terminal journal has a sequence gap or exceeds its fence");
            }
            self.after = record.sequence;
            return Ok(Some(record));
        }
    }
}

pub fn atomic_json<T: serde::Serialize>(directory: &Path, name: &str, value: &T) -> Result<()> {
    let encoded = encode_metadata_json(value)?;
    let temporary = directory.join(format!("{name}.tmp"));
    let mut file = open_regular(
        &temporary,
        OpenOptions::new().write(true).create(true).truncate(true),
    )?;
    file.write_all(&encoded)?;
    file.sync_all()?;
    fs::rename(temporary, directory.join(name))?;
    File::open(directory)?.sync_all()?;
    Ok(())
}

// O_NONBLOCK keeps a FIFO open from blocking; it does not make regular disk I/O async.
pub fn open_regular(path: &Path, options: &mut OpenOptions) -> Result<File> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() => {
            bail!(
                "Session storage path is not a regular file: {}",
                path.display()
            );
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let file = options
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        bail!(
            "Session storage path is not a regular file: {}",
            path.display()
        );
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marker(data: &str) -> RecordData {
        RecordData::Marker { data: data.into() }
    }

    fn sequences(mut snapshot: Snapshot) -> Result<Vec<u64>> {
        let mut sequences = Vec::new();
        while let Some(record) = snapshot.next_record()? {
            sequences.push(record.sequence);
        }
        Ok(sequences)
    }

    #[test]
    fn replay_spans_checkpoints_the_journal_file_and_the_memory_tail() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut journal = Journal::new(root.path(), 10 * SEGMENT_BYTES)?;
        journal.append(marker("compacted"), 1)?;
        journal.flush()?;
        journal.compact()?;
        journal.append(marker("flushed"), 2)?;
        journal.flush()?;
        let mut old = journal.snapshot(0)?;
        journal.append(RecordData::Resize { cols: 99, rows: 35 }, 3)?;
        assert_eq!(journal.unflushed_since(), Some(3));
        assert_eq!(sequences(journal.snapshot(0)?)?, [1, 2, 3]);
        assert_eq!(sequences(journal.snapshot(2)?)?, [3]);
        assert_eq!(old.next_record()?.unwrap().sequence, 1);
        assert_eq!(old.next_record()?.unwrap().sequence, 2);
        assert_eq!(old.next_record()?, None);
        journal.append(RecordData::Exit { exit_code: 7 }, 4)?;
        assert_eq!(journal.unflushed_since(), None);
        assert_eq!(
            fs::read_to_string(root.path().join("journal.jsonl"))?
                .lines()
                .count(),
            3
        );
        Ok(())
    }

    #[test]
    fn rebase_discards_history_covered_by_the_screen_snapshot() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut journal = Journal::new(root.path(), 10 * SEGMENT_BYTES)?;
        for at in 1..=2 {
            journal.append(marker("compacted"), at)?;
        }
        journal.flush()?;
        journal.compact()?;
        journal.append(marker("flushed"), 3)?;
        journal.flush()?;
        for at in 4..=6 {
            journal.append(marker("memory"), at)?;
        }
        assert!(journal.rebase(5).is_err(), "rebase without a screen file");
        fs::write(root.path().join(SCREEN_FILE), "{\"sequence\":4}\nscreen")?;
        assert!(journal.rebase(5).is_err(), "rebase past the screen fence");
        fs::write(root.path().join(SCREEN_FILE), "{\"sequence\":5}\nscreen")?;
        journal.rebase(5)?;
        assert!(journal.checkpoints.is_empty());
        assert_eq!(journal.archive_bytes, 0);
        assert!(!root.path().join("checkpoint-0000000001.gz").exists());
        assert_eq!(fs::metadata(root.path().join("journal.jsonl"))?.len(), 0);
        assert_eq!(journal.unflushed_since(), Some(6));
        assert_eq!(sequences(journal.snapshot(5)?)?, [6]);
        assert!(journal.snapshot(4).is_err());
        assert!(journal.rebase(4).is_err());
        Ok(())
    }

    #[test]
    fn failed_writes_keep_the_tail_and_retries_replace_partial_bytes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut journal = Journal::new(root.path(), 10 * SEGMENT_BYTES)?;
        let first = journal.append(marker("first"), 1)?;
        journal.flush()?;
        journal.active.write_all_at(
            b"{\"type\":\"output\",\"data\":\"partial\n",
            journal.active_bytes,
        )?;
        journal.append(RecordData::Exit { exit_code: 7 }, 2)?;
        let retained = fs::read_to_string(root.path().join("journal.jsonl"))?;
        assert!(!retained.contains("partial"), "{retained}");
        assert_eq!(journal.snapshot(0)?.next_record()?, Some(first));

        let data = "x".repeat(SEGMENT_BYTES as usize / 2);
        for at in 3..=4 {
            journal.append(RecordData::Output { data: data.clone() }, at)?;
        }
        let temporary = root.path().join("checkpoint-0000000001.gz.tmp");
        fs::create_dir(&temporary)?;
        assert!(journal
            .append(RecordData::Output { data: data.clone() }, 5)
            .is_err());
        assert!(!root.path().join("checkpoint-0000000001.gz").exists());
        assert_eq!(sequences(journal.snapshot(0)?)?, [1, 2, 3, 4]);
        fs::remove_dir(&temporary)?;
        journal.append(RecordData::Output { data }, 5)?;
        assert_eq!(journal.checkpoints.len(), 1);
        assert_eq!(sequences(journal.snapshot(0)?)?, [1, 2, 3, 4, 5]);
        Ok(())
    }

    #[test]
    fn checkpoint_end_is_validated_before_publishing_its_final_record() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut journal = Journal::new(root.path(), 100000)?;
        let record = journal.append(
            RecordData::Output {
                data: "x".repeat(64000),
            },
            1,
        )?;
        journal.flush()?;
        journal.compact()?;
        let checkpoint = &journal.checkpoints[0].0;
        let original = fs::read(checkpoint)?;
        let mut valid = journal.snapshot(0)?;
        assert_eq!(valid.next_record()?, Some(record.clone()));
        assert_eq!(valid.next_record()?, None);
        for truncate in [false, true] {
            let mut broken = original.clone();
            if truncate {
                broken.truncate(broken.len() - 4);
            } else {
                let crc = broken.len() - 8;
                broken[crc] ^= 1;
            }
            fs::write(checkpoint, broken)?;
            assert!(journal.snapshot(0)?.next_record().is_err());
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        let mut encoded = serde_json::to_vec(&record)?;
        encoded.push(b'\n');
        encoder.write_all(&encoded)?;
        let mut extra_member = original.clone();
        extra_member.extend(encoder.finish()?);
        fs::write(checkpoint, extra_member)?;
        assert!(journal.snapshot(0)?.next_record().is_err());
        fs::write(checkpoint, &original[..original.len() / 2])?;
        assert!(journal.snapshot(0)?.next_record().is_err());
        Ok(())
    }
}
