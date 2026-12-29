//! A rolling queue. Only coordinated repairs may overlap in scope. Admit the
//! next disjoint assignment as soon as any worker finishes.
use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc;
use std::thread;

pub(super) enum Control {
    Continue,
    StopAdmitting,
    Abort(String),
}

fn next_disjoint<T>(
    pending: &mut VecDeque<usize>,
    active: &[usize],
    jobs: &[T],
    overlaps: &impl Fn(&T, &T) -> bool,
) -> Option<usize> {
    let pos = pending
        .iter()
        .position(|i| active.iter().all(|j| !overlaps(&jobs[*i], &jobs[*j])))?;
    pending.remove(pos)
}

pub(super) fn run_controlled<T: Sync, U: Send>(
    jobs: &[T],
    limit: usize,
    overlaps: impl Fn(&T, &T) -> bool,
    work: impl Fn(&T) -> U + Sync,
    mut on_done: impl FnMut(usize, U) -> Control,
    on_abort: impl Fn(),
) -> Result<(), String> {
    let mut pending: VecDeque<usize> = (0..jobs.len()).collect();
    let mut active: Vec<usize> = Vec::new();
    let mut stop_admitting = false;
    let (send, recv) = mpsc::channel();
    thread::scope(|scope| {
        while (!pending.is_empty() && !stop_admitting) || !active.is_empty() {
            while !stop_admitting && active.len() < limit {
                let Some(i) = next_disjoint(&mut pending, &active, jobs, &overlaps) else {
                    break;
                };
                let send = send.clone();
                let work = &work;
                if thread::Builder::new()
                    .spawn_scoped(scope, move || {
                        let _ = send.send((i, work(&jobs[i])));
                    })
                    .is_err()
                {
                    on_abort();
                    return Err("Could not start review worker.".into());
                }
                active.push(i);
            }
            if active.is_empty() {
                break;
            }
            let Ok((i, outcome)) = recv.recv() else {
                on_abort();
                return Err("Review worker stopped.".into());
            };
            active.retain(|j| *j != i);
            match on_done(i, outcome) {
                Control::Continue => (),
                Control::StopAdmitting => {
                    stop_admitting = true;
                    pending.clear();
                }
                Control::Abort(err) => {
                    on_abort();
                    return Err(err);
                }
            }
        }
        Ok(())
    })
}

pub(super) fn run<T: Sync, U: Send>(
    jobs: &[T],
    limit: usize,
    overlaps: impl Fn(&T, &T) -> bool,
    work: impl Fn(&T) -> Result<U, String> + Sync,
    progress: impl Fn(usize, usize) -> Result<(), String>,
) -> Result<Vec<U>, String> {
    let mut done = BTreeMap::new();
    progress(0, jobs.len())?;
    run_controlled(
        jobs,
        limit,
        overlaps,
        work,
        |i, result| match result {
            Ok(value) => {
                done.insert(i, value);
                match progress(done.len(), jobs.len()) {
                    Ok(()) => Control::Continue,
                    Err(err) => Control::Abort(err),
                }
            }
            Err(err) => Control::Abort(err),
        },
        || (),
    )?;
    Ok(done.into_values().collect())
}
