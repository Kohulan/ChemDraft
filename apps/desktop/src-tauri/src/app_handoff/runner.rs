use super::{
    arming::ApprovedBuild,
    command_line::{Pipeline, Values},
    temp_files::{self, TempFiles},
    wire::{Diagnostic, RunCode, StepResult, INPUT_BYTES, STDERR_BYTES, STDERR_TAIL_BYTES},
    workspace,
};
#[cfg(unix)]
use crate::local_engine::platform;
use serde_json::Value;
use std::{
    ffi::OsString,
    io::{self, Read},
    ops::Range,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug)]
pub(super) struct Failure {
    pub code: RunCode,
    pub message: String,
    pub diagnostic: Option<Box<Diagnostic>>,
}

impl Failure {
    pub(super) fn new(code: RunCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            diagnostic: None,
        }
    }

    fn step(mut self, id: &str, exit: Option<i32>, json: Option<Value>, stderr: &[u8]) -> Self {
        let start = stderr.len().saturating_sub(STDERR_TAIL_BYTES);
        let tail = String::from_utf8_lossy(&stderr[start..]);
        let tail = tail.trim();
        let stderr_tail = if tail.is_empty() {
            None
        } else if path_like(&String::from_utf8_lossy(stderr)) {
            Some("[Companion diagnostic contains a local path.]".into())
        } else {
            let mut end = tail.len().min(STDERR_TAIL_BYTES);
            while !tail.is_char_boundary(end) {
                end -= 1;
            }
            Some(tail[..end].into())
        };
        self.diagnostic = Some(Box::new(Diagnostic {
            step: id.into(),
            exit_code: exit,
            json,
            stderr_tail,
        }));
        self
    }
}

pub(super) struct Completed {
    pub steps: Vec<StepResult>,
    pub output: Option<Output>,
}

pub(super) enum Output {
    Temporary(PathBuf),
    Workspace(workspace::Output),
}

#[derive(Clone, Copy)]
pub(super) struct RunFiles<'a> {
    pub temp: &'a TempFiles,
    pub workspace: Option<&'a Path>,
}

pub(super) trait Stop: Sync {
    fn stopped(&self) -> bool;
}

impl Stop for AtomicBool {
    fn stopped(&self) -> bool {
        self.load(Ordering::Acquire)
    }
}

pub(super) struct InvocationLimit<'a> {
    quitting: &'a AtomicBool,
    cancelled: Option<tokio::sync::watch::Receiver<bool>>,
    pub deadline: Instant,
}

impl<'a> InvocationLimit<'a> {
    pub(super) fn new(
        quitting: &'a AtomicBool,
        arm: &super::arming::Arm,
        deadline: Instant,
    ) -> Self {
        Self {
            quitting,
            cancelled: arm.is_assistant().then(|| arm.cancellation()),
            deadline: if arm.is_assistant() {
                deadline.min(arm.deadline())
            } else {
                deadline
            },
        }
    }
}

impl Stop for InvocationLimit<'_> {
    fn stopped(&self) -> bool {
        self.quitting.load(Ordering::Acquire)
            || self.cancelled.as_ref().is_some_and(|end| *end.borrow())
    }
}

// These are the shared plugin tool result limits (PluginRequestLimits).
const RESULT_BYTES: usize = 8 * 1024 * 1024;
const RESULT_NODES: usize = 250_000;
const RESULT_LIMIT: &str =
    "The combined companion reports exceed the 8 MiB or 250,000 JSON node response limit.";

#[derive(Default)]
pub(super) struct ReportBudget {
    bytes: usize,
    nodes: usize,
}

impl ReportBudget {
    pub(super) fn charge(
        &mut self,
        fragment: &impl serde::Serialize,
        extra_bytes: usize,
    ) -> Result<(), Failure> {
        fn nodes(value: &Value) -> usize {
            1 + match value {
                Value::Object(values) => values.values().map(nodes).sum::<usize>(),
                Value::Array(values) => values.iter().map(nodes).sum(),
                _ => 0,
            }
        }
        let value = serde_json::to_value(fragment).expect("serializable companion report");
        self.bytes += serde_json::to_vec(&value).expect("serializable JSON").len() + extra_bytes;
        self.nodes += nodes(&value);
        self.check()
    }

    pub(super) fn check(&self) -> Result<(), Failure> {
        if self.bytes > RESULT_BYTES || self.nodes > RESULT_NODES {
            Err(Failure::new(RunCode::BadOutput, RESULT_LIMIT))
        } else {
            Ok(())
        }
    }
}

pub(super) const PIPELINE_LIMIT: Duration = Duration::from_secs(600);

/// Run every declared step once. `deadline` is at most `PIPELINE_LIMIT` from the start; a retry
/// sequence passes an earlier one when its own total bound ends first.
pub(super) fn run(
    pipeline: &Pipeline,
    build: &ApprovedBuild,
    files: RunFiles<'_>,
    start_step: impl FnMut(&[OsString], &Path, bool, Instant) -> Result<ChildProcess, Failure>,
    stopped: &dyn Stop,
    deadline: Instant,
) -> Result<Completed, Failure> {
    let values = Values {
        combination: &build.combination,
        parameters: build.options.parameters.as_ref(),
    };
    let mut budget = ReportBudget::default();
    budget.charge(
        &super::wire::RunResult::Done {
            steps: Vec::new(),
            opened: false,
            sequence: build
                .retry
                .as_ref()
                .map(|_| super::wire::Sequence::after(1)),
        },
        0,
    )?;
    run_range(
        pipeline,
        values,
        files,
        start_step,
        stopped,
        deadline,
        (0..pipeline.steps.len(), &mut budget),
    )
    .map_err(|(_, failure)| failure)
}

/// Runs an independent segment so a candidate batch can share its preflight. A failed segment
/// still reports the steps that completed before the failure.
pub(super) fn run_range(
    pipeline: &Pipeline,
    values: Values<'_>,
    files: RunFiles<'_>,
    start_step: impl FnMut(&[OsString], &Path, bool, Instant) -> Result<ChildProcess, Failure>,
    stopped: &dyn Stop,
    deadline: Instant,
    (range, budget): (Range<usize>, &mut ReportBudget),
) -> Result<Completed, (Vec<StepResult>, Failure)> {
    let mut results = Vec::new();
    let output = execute_steps(
        pipeline,
        values,
        files,
        start_step,
        stopped,
        deadline,
        (&mut results, range, budget),
    );
    match output {
        Ok(output) => Ok(Completed {
            steps: results,
            output,
        }),
        Err(failure) => Err((results, failure)),
    }
}

fn execute_steps(
    pipeline: &Pipeline,
    values: Values<'_>,
    files: RunFiles<'_>,
    mut start_step: impl FnMut(&[OsString], &Path, bool, Instant) -> Result<ChildProcess, Failure>,
    stopped: &dyn Stop,
    deadline: Instant,
    (results, range, budget): (&mut Vec<StepResult>, Range<usize>, &mut ReportBudget),
) -> Result<Option<Output>, Failure> {
    let mut previous = None;
    let mut final_output = None;
    let mut selected_output = None;
    let deadline = deadline.min(Instant::now() + PIPELINE_LIMIT);
    for index in range {
        let step = &pipeline.steps[index];
        let temp = files.temp;
        let rendered = pipeline
            .render_with(
                step,
                values,
                &temp.root,
                &temp.stem,
                previous.as_deref(),
                files.workspace,
            )
            .map_err(|error| Failure::new(RunCode::BadParam, error))?;
        if rendered.reads_previous
            && previous
                .as_deref()
                .is_none_or(|path| !verified_output(&temp.root, path))
        {
            return Err(Failure::new(RunCode::BadOutput, "The preceding companion step did not create a regular output file in the handoff folder."));
        }
        if rendered.output.as_ref().is_some_and(|path| {
            !path
                .symlink_metadata()
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        }) {
            return Err(Failure::new(
                RunCode::BadOutput,
                "The declared companion output file already exists.",
            ));
        }
        if step.uses_workspace() && !files.workspace.is_some_and(workspace::is_current) {
            return Err(Failure::new(
                RunCode::WriteFailed,
                "The companion workspace changed before the step could run.",
            ));
        }
        check_launch_time(deadline, stopped)?;
        let mut child = start_step(&rendered.args, &temp.root, index == 0, deadline)?;
        let step_deadline =
            deadline.min(Instant::now() + Duration::from_secs(step.timeout_seconds));
        let captured = child
            .capture_until(step_deadline, stopped, |child, _| child.try_wait())
            .map_err(|error| {
                let (code, message) = match error {
                    CaptureError::Timeout => {
                        (RunCode::Timeout, "exceeded its time limit or was stopped")
                    }
                    CaptureError::Limit => (
                        RunCode::BadOutput,
                        "exceeded the 1 MiB stdout or 256 KiB stderr limit",
                    ),
                    CaptureError::Io => (
                        RunCode::BadOutput,
                        "could not be supervised or its output could not be read",
                    ),
                };
                Failure::new(code, format!("Companion step \"{}\" {message}.", step.id)).step(
                    &step.id,
                    None,
                    None,
                    &[],
                )
            })?;
        let open = pipeline.open.as_ref().filter(|open| open.step == step.id);
        let parsed = parse_output(&captured.stdout, open.map(|open| open.json_field.as_str()));
        if !captured.status.success() {
            return Err(Failure::new(
                RunCode::ExitNonzero,
                format!("Companion step \"{}\" exited unsuccessfully.", step.id),
            )
            .step(
                &step.id,
                captured.status.code(),
                parsed.map(|(json, _)| json),
                &captured.stderr,
            ));
        }
        let (json, reported_path) = parsed.ok_or_else(|| {
            Failure::new(
                RunCode::BadOutput,
                format!(
                    "Companion step \"{}\" did not return one bounded JSON value.",
                    step.id
                ),
            )
            .step(&step.id, captured.status.code(), None, &captured.stderr)
        })?;
        if index == 0
            && !json
                .get("version")
                .and_then(Value::as_str)
                .is_some_and(|version| {
                    pipeline
                        .tested_versions
                        .iter()
                        .any(|tested| tested == version)
                })
        {
            return Err(Failure::new(
                RunCode::VersionUntested,
                format!(
                    "The installed companion did not report a tested version. Tested versions: {}.",
                    pipeline.tested_versions.join(", ")
                ),
            )
            .step(
                &step.id,
                captured.status.code(),
                Some(json),
                &captured.stderr,
            ));
        }
        if let Some(open) = open {
            let result = reported_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .ok_or("must contain a nonempty file path string")
                .and_then(|path| {
                    workspace::Output::capture(
                        files.workspace.ok_or("requires a companion workspace")?,
                        Path::new(path),
                        open.extension,
                    )
                });
            selected_output = Some(Output::Workspace(result.map_err(|reason| {
                Failure::new(
                    RunCode::BadOutput,
                    format!(
                        "Companion step \"{}\" JSON field \"{}\" {reason}.",
                        step.id, open.json_field
                    ),
                )
            })?));
        }
        previous = rendered.output;
        if let Some(path) = &previous {
            if !verified_output(&temp.root, path) {
                return Err(Failure::new(
                    RunCode::BadOutput,
                    format!(
                        "Companion step \"{}\" did not create its declared regular output file.",
                        step.id
                    ),
                ));
            }
            final_output = Some(Output::Temporary(path.clone()));
        }
        let report = StepResult {
            id: step.id.clone(),
            json,
        };
        budget.charge(&report, usize::from(!results.is_empty()))?;
        results.push(report);
    }
    Ok(if pipeline.open.is_some() {
        selected_output
    } else {
        final_output
    })
}

pub(super) fn check_launch_time(deadline: Instant, stopped: &dyn Stop) -> Result<(), Failure> {
    if Instant::now() >= deadline || stopped.stopped() {
        return Err(Failure::new(
            RunCode::Timeout,
            "The companion pipeline ended before its next step.",
        ));
    }
    Ok(())
}

pub(super) fn verified_output(directory: &Path, path: &Path) -> bool {
    directory
        .canonicalize()
        .is_ok_and(|canonical| canonical == directory)
        && path
            .strip_prefix(directory)
            .ok()
            .is_some_and(|relative| temp_files::plain_path(directory, relative, false).is_ok())
}

fn isolated_command(program: &Path, args: &[OsString], cwd: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        };
        let keys = ["SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"];
        // The system drive need not be C:. Build a fixed system-only PATH from SystemRoot.
        if let Some(root) = std::env::var_os("SystemRoot") {
            let root = PathBuf::from(root);
            if let Ok(path) = std::env::join_paths([root.join("System32"), root]) {
                command.env("PATH", path);
            }
        }
        command.envs(
            keys.iter()
                .filter_map(|key| std::env::var_os(key).map(|value| (*key, value))),
        );
        command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    #[cfg(not(windows))]
    {
        let keys = ["HOME", "TMPDIR", "LANG"];
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.envs(
            keys.iter()
                .filter_map(|key| std::env::var_os(key).map(|value| (*key, value))),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
}

/// Capture and quit share the child handle. The lock keeps a Unix group id reserved
/// until the final group sweep and reap, so quit cannot signal a recycled pid.
struct ProcessTree {
    child: Child,
    reaped: Option<ExitStatus>,
    #[cfg(windows)]
    job: super::windows_process::WindowsJob,
}

impl ProcessTree {
    fn kill(&mut self) {
        if self.reaped.is_some() {
            return;
        }
        #[cfg(unix)]
        platform::kill_process_tree(self.child.id());
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
    }

    fn poll(
        &mut self,
        poll: impl FnOnce(&mut Child) -> io::Result<Option<ExitStatus>>,
    ) -> io::Result<Option<ExitStatus>> {
        if self.reaped.is_some() {
            return Ok(self.reaped);
        }
        #[cfg(unix)]
        if !platform::sweep_exited_process_group(self.child.id(), false)? {
            return Ok(None);
        }
        self.reaped = poll(&mut self.child)?;
        #[cfg(windows)]
        if self.reaped.is_some() {
            self.job.terminate();
        }
        Ok(self.reaped)
    }
}

pub(super) struct ChildProcess {
    tree: Arc<Mutex<ProcessTree>>,
}

impl Drop for ChildProcess {
    fn drop(&mut self) {
        if self.tree.lock().unwrap().reaped.is_none() {
            self.terminate();
        }
    }
}

#[derive(Default)]
pub(super) struct LiveProcesses {
    trees: Mutex<Vec<Weak<Mutex<ProcessTree>>>>,
    closed: AtomicBool,
}

impl LiveProcesses {
    // Register in the same critical section as spawn. The Windows force-exit watchdog can
    // close this registry independently of arms, menus, consent I/O or the event loop.
    pub(super) fn start(
        &self,
        spawn: impl FnOnce() -> Result<ChildProcess, Failure>,
    ) -> Result<ChildProcess, Failure> {
        let mut trees = self.trees.lock().unwrap();
        if self.closed.load(Ordering::Relaxed) {
            return Err(Failure::new(RunCode::Timeout, "ChemDraft is quitting."));
        }
        let process = spawn()?;
        trees.retain(|tree| tree.strong_count() > 0);
        trees.push(Arc::downgrade(&process.tree));
        Ok(process)
    }

    pub(super) fn close(&self) {
        let trees = {
            let trees = self.trees.lock().unwrap();
            self.closed.store(true, Ordering::Relaxed);
            trees.iter().filter_map(Weak::upgrade).collect()
        };
        terminate_trees(trees);
    }
}

fn terminate_trees(mut trees: Vec<Arc<Mutex<ProcessTree>>>) {
    let deadline = Instant::now() + Duration::from_secs(2);
    for tree in &trees {
        tree.lock().unwrap().kill();
    }
    while !trees.is_empty() {
        trees.retain(|tree| !matches!(tree.lock().unwrap().poll(Child::try_wait), Ok(Some(_))));
        if Instant::now() >= deadline || trees.is_empty() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum CaptureError {
    Timeout,
    Limit,
    Io,
}

#[derive(Debug)]
pub(super) struct Captured {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

struct CaptureLimits<'a> {
    deadline: Instant,
    stopped: &'a dyn Stop,
    exceeded: AtomicBool,
    /// How many of the two pipe readers have returned, whatever their result.
    drained: AtomicUsize,
}

impl CaptureLimits<'_> {
    fn check(&self) -> Result<(), CaptureError> {
        if self.exceeded.load(Ordering::Acquire) {
            Err(CaptureError::Limit)
        } else if self.stopped.stopped() || Instant::now() >= self.deadline {
            Err(CaptureError::Timeout)
        } else {
            Ok(())
        }
    }

    /// Counts a pipe reader that has returned, and passes its result on.
    fn drained<T>(&self, output: T) -> T {
        self.drained.fetch_add(1, Ordering::AcqRel);
        output
    }

    fn pause(&self) {
        thread::sleep(
            self.deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(10)),
        );
    }
}

impl ChildProcess {
    pub(super) fn spawn_before(
        program: &Path,
        args: &[OsString],
        cwd: &Path,
        deadline: Instant,
        stopped: &dyn Stop,
    ) -> Result<Self, Failure> {
        let command = isolated_command(program, args, cwd);
        check_launch_time(deadline, stopped)?;
        Self::spawn_command(command).map_err(|_| {
            Failure::new(
                RunCode::ToolMissing,
                "ChemDraft could not start the declared companion executable.",
            )
        })
    }

    #[cfg(test)]
    pub(super) fn spawn(program: &Path, args: &[OsString], cwd: &Path) -> io::Result<Self> {
        Self::spawn_command(isolated_command(program, args, cwd))
    }

    fn spawn_command(command: Command) -> io::Result<Self> {
        #[cfg(windows)]
        let (child, job) = Self::start(
            command,
            |child| {
                // A job that attached to a child that then did not resume is dropped here, and
                // closing it ends the child.
                let job = super::windows_process::WindowsJob::attach(child)?;
                super::windows_process::resume_windows_child(child)?;
                Ok(job)
            },
            Box::new(Child::try_wait),
        )?;
        #[cfg(not(windows))]
        let (child, ()) = Self::start(command, |_| Ok(()), Box::new(Child::try_wait))?;
        Ok(Self {
            tree: Arc::new(Mutex::new(ProcessTree {
                child,
                reaped: None,
                #[cfg(windows)]
                job,
            })),
        })
    }

    #[cfg(test)]
    pub(super) fn start_isolated<S>(
        program: &Path,
        args: &[OsString],
        cwd: &Path,
        setup: impl FnOnce(&Child) -> io::Result<S>,
        poll: ExitPoll,
    ) -> io::Result<(Child, S)> {
        Self::start(isolated_command(program, args, cwd), setup, poll)
    }

    /// Starts `command`, then runs `setup`, which must succeed before the child may run: on Windows
    /// the child is created suspended, and `setup` attaches its job and resumes it. This runs in
    /// the click's launch gate, under the consent store lock (and the stage lock on a first
    /// launch). So when `setup` fails, the child is only asked to end here, never waited for; it
    /// is reaped outside every lock (`discard`). It is never resumed, and `setup`'s error is
    /// returned as it is.
    fn start<S>(
        mut command: Command,
        setup: impl FnOnce(&Child) -> io::Result<S>,
        poll: ExitPoll,
    ) -> io::Result<(Child, S)> {
        let mut child = command.spawn()?;
        match setup(&child) {
            Ok(ready) => Ok((child, ready)),
            Err(error) => {
                // Asking for the end does not wait for it.
                let _ = child.kill();
                discard(child, poll);
                Err(error)
            }
        }
    }

    #[cfg(test)]
    pub(super) fn capture(
        &mut self,
        timeout: Duration,
        stopped: &dyn Stop,
    ) -> Result<Captured, CaptureError> {
        self.capture_polling(timeout, stopped, |child, _| child.try_wait())
    }

    /// `capture`, with `poll` in place of `Child::try_wait` for seeing the child's exit, so a
    /// test can order a stop against it. `poll` is also told whether both pipe readers have
    /// returned, so a test can hold the exit back until they have.
    #[cfg(test)]
    pub(super) fn capture_polling(
        &mut self,
        timeout: Duration,
        stopped: &dyn Stop,
        poll: impl FnMut(&mut Child, bool) -> io::Result<Option<ExitStatus>>,
    ) -> Result<Captured, CaptureError> {
        self.capture_until(Instant::now() + timeout, stopped, poll)
    }

    fn capture_until(
        &mut self,
        deadline: Instant,
        stopped: &dyn Stop,
        poll: impl FnMut(&mut Child, bool) -> io::Result<Option<ExitStatus>>,
    ) -> Result<Captured, CaptureError> {
        let (stdout, stderr) = {
            let mut tree = self.tree.lock().unwrap();
            (
                tree.child.stdout.take().expect("piped companion stdout"),
                tree.child.stderr.take().expect("piped companion stderr"),
            )
        };
        let limits = CaptureLimits {
            deadline,
            stopped,
            exceeded: AtomicBool::new(false),
            drained: AtomicUsize::new(0),
        };
        #[cfg(unix)]
        if nonblocking_pipe(&stdout)
            .and_then(|()| nonblocking_pipe(&stderr))
            .is_err()
        {
            self.terminate();
            return Err(CaptureError::Io);
        }
        thread::scope(|scope| {
            let stdout = scope.spawn(|| limits.drained(drain(stdout, INPUT_BYTES, &limits)));
            let stderr = scope.spawn(|| limits.drained(drain(stderr, STDERR_BYTES, &limits)));
            let status = self.wait(&limits, poll);
            let stdout = stdout.join();
            let stderr = stderr.join();
            let status = status?;
            let stdout = stdout.map_err(|_| CaptureError::Io)??;
            let stderr = stderr.map_err(|_| CaptureError::Io)??;
            limits.check()?;
            Ok(Captured {
                status,
                stdout,
                stderr,
            })
        })
    }

    fn wait(
        &mut self,
        limits: &CaptureLimits<'_>,
        mut poll: impl FnMut(&mut Child, bool) -> io::Result<Option<ExitStatus>>,
    ) -> Result<ExitStatus, CaptureError> {
        loop {
            if let Err(error) = limits.check() {
                self.terminate();
                return Err(error);
            }
            let status = self
                .tree
                .lock()
                .unwrap()
                .poll(|child| poll(child, limits.drained.load(Ordering::Acquire) == 2));
            match status {
                Ok(Some(status)) => {
                    // A stop set after the check above wins over an exit seen only now, so a
                    // quit can never be reported as the step finishing normally.
                    limits.check()?;
                    return Ok(status);
                }
                Ok(None) => limits.pause(),
                Err(_) => {
                    self.terminate();
                    return Err(CaptureError::Io);
                }
            }
        }
    }

    fn terminate(&mut self) {
        terminate_trees(vec![self.tree.clone()]);
    }
}

/// Reports, without waiting, whether a child whose setup failed has ended: `Child::try_wait`, or a
/// stand-in in tests.
pub(super) type ExitPoll = Box<dyn FnMut(&mut Child) -> io::Result<Option<ExitStatus>> + Send>;

/// How long a child whose setup failed is given to end after its kill before its handles are
/// closed without waiting further.
const REAP_LIMIT: Duration = Duration::from_secs(30);

/// Reaps a child whose setup failed, after its kill was requested, on a thread of its own, so the
/// launch that started it returns at once. If no thread can be started, the child is dropped here:
/// its handles close without a wait, and a child the kill did not end stays suspended.
fn discard(child: Child, poll: ExitPoll) {
    let _ = thread::Builder::new()
        .name("companion-reaper".into())
        .spawn(move || reap(child, poll));
}

/// Waits a bounded time for `child` to end, asking again for its end while it has not. Dropping
/// the child closes its handles; a child that never ends stays suspended, never resumed.
fn reap(mut child: Child, mut poll: ExitPoll) {
    let limit = Instant::now() + REAP_LIMIT;
    while matches!(poll(&mut child), Ok(None)) && Instant::now() < limit {
        let _ = child.kill();
        thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(unix)]
fn nonblocking_pipe(pipe: &impl std::os::fd::AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    // Change only the parent's read end. A descendant can outlive the process group and
    // keep the write end open, so the reader needs to be able to stop without waiting for EOF.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn drain(
    mut reader: impl Read,
    cap: usize,
    limits: &CaptureLimits<'_>,
) -> Result<Vec<u8>, CaptureError> {
    let mut output = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        #[cfg(unix)]
        limits.check()?;
        let read = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            #[cfg(unix)]
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                limits.pause();
                continue;
            }
            Err(_) => return Err(CaptureError::Io),
        };
        let available = cap - output.len();
        output.extend_from_slice(&buffer[..read.min(available)]);
        if read > available {
            limits.exceeded.store(true, Ordering::Release);
        }
    }
    Ok(output)
}

pub(super) fn parse_output(
    bytes: &[u8],
    path_field: Option<&str>,
) -> Option<(Value, Option<String>)> {
    if bytes.len() > INPUT_BYTES {
        return None;
    }
    let mut value: Value = serde_json::from_slice(bytes).ok()?;
    let mut path = None;
    if let Some(Value::String(text)) = path_field.and_then(|field| value.get_mut(field)) {
        path = Some(std::mem::replace(text, REDACTED_PATH.into()));
    }
    let mut nodes = 0;
    (redact(&mut value, 0, &mut nodes) && serde_json::to_vec(&value).ok()?.len() <= INPUT_BYTES)
        .then_some((value, path))
}

fn redact(value: &mut Value, depth: usize, nodes: &mut usize) -> bool {
    *nodes += 1;
    if depth > 32 || *nodes > RESULT_NODES {
        return false;
    }
    match value {
        Value::String(text) if path_like(text) => {
            *text = REDACTED_PATH.into();
            true
        }
        Value::Object(entries) => {
            entries.len() <= 1024
                && entries.iter_mut().all(|(key, value)| {
                    !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                        && !path_like(key)
                        && redact(value, depth + 1, nodes)
                })
        }
        Value::Array(entries) => entries
            .iter_mut()
            .all(|value| redact(value, depth + 1, nodes)),
        _ => true,
    }
}

/// What a path-like string in a companion report becomes before ChemDraft returns the report.
pub(super) const REDACTED_PATH: &str = "[local path removed]";

pub(super) fn path_like(text: &str) -> bool {
    // Do not return toolkit filenames or paths from tool-produced output or traceback text.
    // Keep crystallography strings such as P2(1)/c and ordinary numeric fractions.
    text.contains('\\')
        || text.contains("file:")
        || text.char_indices().any(|(index, ch)| {
            ch == '/'
                && text[..index].chars().next_back().is_none_or(|previous| {
                    // Parenthesized screw axes can precede a glide plane or mirror planes.
                    let screw_axis = previous == ')'
                        && text[..index - 1]
                            .rsplit_once('(')
                            .is_some_and(|(axis, subscript)| {
                                axis.ends_with(|c: char| c.is_ascii_digit())
                                    && !subscript.is_empty()
                                    && subscript.bytes().all(|c| c.is_ascii_digit())
                            });
                    !previous.is_alphanumeric() && !screw_axis
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_redact_punctuation_adjacent_paths_in_json_and_stderr() {
        for (text, redacted) in [
            ("Saved:/Users/name/x.cif", true),
            ("output:/Users/My Files/x.cif", true),
            (r"output:C:\Users\name\x.cif", true),
            (r"Saved:\\server\share\x.cif", true),
            ("Saved:C:/Users/name/file.cif", true),
            ("error,/private/tmp/file", true),
            ("details—/Users/name/x.cif", true),
            ("P2(1)/c", false),
            ("P6(3)/mmc", false),
            ("1/2", false),
            ("P2(1)/c at 1/2 occupancy", false),
        ] {
            let bytes = serde_json::to_vec(&serde_json::json!({"message":text})).unwrap();
            let (value, _) = parse_output(&bytes, None).unwrap();
            assert_eq!(
                value["message"],
                if redacted { REDACTED_PATH } else { text }
            );
            let failure = Failure::new(RunCode::ExitNonzero, "failed").step(
                "build",
                Some(1),
                None,
                text.as_bytes(),
            );
            let stderr = failure.diagnostic.unwrap().stderr_tail.unwrap();
            assert_eq!(
                stderr,
                if redacted {
                    "[Companion diagnostic contains a local path.]"
                } else {
                    text
                }
            );
        }
    }
}
