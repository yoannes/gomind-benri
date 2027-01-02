//! Host observations only. Never inspect the command, process list or output.
use serde::Serialize;
use std::fs::File;
use std::io::Read;

#[derive(Clone, Copy)]
pub(super) struct Cpu {
    busy: u64,
    idle: u64,
    wait: u64,
}

impl Cpu {
    fn parse(line: &str) -> Option<Self> {
        let mut fields = line.split_whitespace();
        if fields.next()? != "cpu" {
            return None;
        }
        // Linux includes guest time in user/nice. Count the first eight fields once.
        let mut ticks = [0u64; 8];
        for tick in &mut ticks {
            *tick = fields.next()?.parse().ok()?;
        }
        let [user, nice, system, idle, wait, irq, soft_irq, steal] = ticks;
        let busy = [user, nice, system, irq, soft_irq, steal]
            .into_iter()
            .try_fold(0u64, u64::checked_add)?;
        Some(Self { busy, idle, wait })
    }

    fn usage(self, previous: Self) -> Option<(u8, u8)> {
        let busy = self.busy.checked_sub(previous.busy)?;
        let wait = self.wait.checked_sub(previous.wait)?;
        let idle = self.idle.checked_sub(previous.idle)?;
        let total = u128::from(busy) + u128::from(wait) + u128::from(idle);
        if total == 0 {
            return None;
        }
        let percent = |n| u8::try_from((100 * u128::from(n) + total / 2) / total).ok();
        Some((percent(busy)?, percent(wait)?))
    }
}

fn available_mib(info: &str) -> Option<u64> {
    let mut field = info
        .lines()
        .find_map(|s| s.strip_prefix("MemAvailable:"))?
        .split_whitespace();
    let kb = field.next()?.parse::<u64>().ok()?;
    (field.next()? == "kB").then_some(kb / 1024)
}

fn proc_prefix(path: &str) -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let mut data = String::new();
    File::open(path)
        .ok()?
        .take(4096)
        .read_to_string(&mut data)
        .ok()?;
    Some(data)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::cli) struct Sample {
    pub load1: Option<f64>,
    pub available_mib: Option<u64>,
    pub cpu_percent: Option<u8>,
    pub io_wait_percent: Option<u8>,
}

impl Sample {
    pub(super) fn read(previous: &mut Option<Cpu>) -> Self {
        let mut load = 0.0;
        // SAFETY: getloadavg receives space for exactly one writable double.
        let count = unsafe { libc::getloadavg(&raw mut load, 1) };
        let cpu = proc_prefix("/proc/stat").and_then(|s| Cpu::parse(&s));
        let usage = cpu.zip(*previous).and_then(|(now, old)| now.usage(old));
        *previous = cpu;
        Self {
            load1: (count == 1 && load.is_finite() && load >= 0.0)
                .then_some((load * 100.0).round() / 100.0),
            available_mib: proc_prefix("/proc/meminfo").and_then(|s| available_mib(&s)),
            cpu_percent: usage.map(|pair| pair.0),
            io_wait_percent: usage.map(|pair| pair.1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_readings_distinguish_busy_wait_idle_and_missing_data() {
        let first = Cpu::parse("cpu  0 1 2 3 4 5 6 7 0 0").unwrap();
        let second = Cpu::parse("cpu  20 1 12 53 24 5 6 7 8 9").unwrap();
        assert_eq!(second.usage(first), Some((30, 20)));
        assert!(first.usage(second).is_none());
        assert!(first.usage(first).is_none());
        assert!(Cpu::parse("cpu0 0 1 2 3 4 5 6 7").is_none());
        assert!(Cpu::parse("cpu 1 2 3").is_none());
        assert_eq!(
            available_mib("MemFree: 500 kB\nMemAvailable: 4096 kB\n"),
            Some(4)
        );
        assert!(available_mib("MemAvailable: 4 GB").is_none());
        assert!(available_mib("MemTotal: 100 kB").is_none());
    }
}
