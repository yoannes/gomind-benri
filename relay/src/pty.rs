use std::ffi::{CStr, CString};
use std::io;
use std::os::fd::{FromRawFd, IntoRawFd, OwnedFd, RawFd};
use std::sync::Mutex;

// ptsname can return a shared buffer, so both login and terminal launches must
// hold the same lock through the copy into an owned CString.
static SLAVE_NAME: Mutex<()> = Mutex::new(());

pub fn open_master() -> Result<(RawFd, CString), String> {
    // SAFETY: The flags request a fresh, read/write PTY without a controlling terminal.
    let fd = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
    if fd < 0 {
        return Err("posix_openpt failed".into());
    }
    // SAFETY: posix_openpt just returned a valid descriptor exclusively owned here.
    let master = unsafe { OwnedFd::from_raw_fd(fd) };
    // SAFETY: Both calls use the valid PTY master held open by master.
    let ready = unsafe { libc::grantpt(fd) == 0 && libc::unlockpt(fd) == 0 };
    if !ready {
        return Err("grantpt/unlockpt failed".into());
    }
    let _guard = SLAVE_NAME.lock().map_err(|_| "PTY name lock poisoned")?;
    // SAFETY: The master is open, granted and unlocked.
    let name = unsafe { libc::ptsname(fd) };
    if name.is_null() {
        return Err("ptsname failed".into());
    }
    // SAFETY: ptsname succeeded. Copy the NUL-terminated string before releasing the lock.
    let slave = unsafe { CStr::from_ptr(name) }.to_owned();
    Ok((master.into_raw_fd(), slave))
}

pub fn readable(fd: RawFd, timeout_ms: i32) -> bool {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: There is exactly one initialized, writable pollfd for the duration of poll.
    let ready = unsafe { libc::poll(&raw mut pfd, 1, timeout_ms) };
    ready > 0 && pfd.revents & libc::POLLIN != 0
}

pub fn read(fd: RawFd, buf: &mut [u8]) -> io::Result<usize> {
    // SAFETY: The buffer is exclusively borrowed and writable for the supplied length.
    let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
    usize::try_from(n).map_err(|_| io::Error::last_os_error())
}
