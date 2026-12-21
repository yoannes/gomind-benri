//! A rolling queue. Only coordinated repairs may overlap in scope. Admit the
//! next disjoint assignment as soon as any worker finishes.
use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc;
use std::thread;

pub(super) fn run<T: Sync, U: Send>(
    jobs: &[T],
    limit: usize,
    overlaps: impl Fn(&T, &T) -> bool,
    work: impl Fn(&T) -> Result<U, String> + Sync,
    progress: impl Fn(usize, usize) -> Result<(), String>,
) -> Result<Vec<U>, String> {
    let mut pending: VecDeque<usize> = (0..jobs.len()).collect();
    let mut active: Vec<usize> = Vec::new();
    let mut done = BTreeMap::new();
    let (send, recv) = mpsc::channel();
    progress(0, jobs.len())?;
    thread::scope(|scope| {
        while !pending.is_empty() || !active.is_empty() {
            while active.len() < limit {
                let next = pending
                    .iter()
                    .position(|i| active.iter().all(|j| !overlaps(&jobs[*i], &jobs[*j])));
                let Some(i) = next.and_then(|n| pending.remove(n)) else {
                    break;
                };
                let send = send.clone();
                let work = &work;
                thread::Builder::new()
                    .spawn_scoped(scope, move || {
                        let _ = send.send((i, work(&jobs[i])));
                    })
                    .map_err(|_| "Could not start review worker.")?;
                active.push(i);
            }
            let (i, result) = recv.recv().map_err(|_| "Review worker stopped.")?;
            active.retain(|j| *j != i);
            done.insert(i, result?);
            progress(done.len(), jobs.len())?;
        }
        Ok(done.into_values().collect())
    })
}
