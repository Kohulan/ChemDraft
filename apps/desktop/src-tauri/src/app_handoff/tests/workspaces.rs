use super::*;

fn workspace_pipeline() -> Pipeline {
    let mut manifest = template();
    manifest["open"] = json!({"step":"build","jsonField":"filed","extension":"cif"});
    manifest["steps"][1]["args"] = json!([
        "workspace-output",
        "workspace={workspaceDir}",
        "{workspaceDir}",
        "{combination.repeat}",
        "{outputFile:xyz}"
    ]);
    for mode in ["missing-field", "outside", "wrong-extension", "directory"] {
        manifest["combinations"][mode] = json!({"repeat":mode});
    }
    let pipeline: Pipeline = serde_json::from_value(manifest).unwrap();
    pipeline.validate().unwrap();
    pipeline
}

#[test]
fn workspace_placeholder_renders_a_single_argument_and_workspace_survives_cache_cleanup() {
    let dir = TestDir::new();
    let app_data = dir.0.join("Application Data");
    let cache = dir.0.join("Cache");
    let pipeline = workspace_pipeline();
    let workspace = workspace::prepare(&app_data, PLUGIN, &pipeline.id).unwrap();
    assert!(workspace.starts_with(app_data.canonicalize().unwrap()));
    assert!(workspace::prepare(&app_data, "../plugin", &pipeline.id).is_err());
    assert!(workspace::prepare(&app_data, PLUGIN, "../companion").is_err());
    assert_ne!(
        workspace,
        workspace::prepare(&app_data, PLUGIN, "MofBuild").unwrap()
    );
    assert_ne!(
        workspace,
        workspace::prepare(&app_data, "org.other.plugin", &pipeline.id).unwrap()
    );
    let marker = workspace.join("workspace marker");
    fs::write(&marker, "{}").unwrap();
    let files = TempFiles::new(&cache, PLUGIN).unwrap();
    let rendered = pipeline
        .render_with(
            &pipeline.steps[1],
            Values {
                combination: "small",
                parameters: None,
            },
            &files.root,
            &files.stem,
            None,
            Some(&workspace),
        )
        .unwrap();
    let mut prefixed = OsString::from("workspace=");
    prefixed.push(&workspace);
    assert_eq!(rendered.args[1], prefixed);
    assert_eq!(rendered.args[2], workspace.as_os_str());
    drop(files);
    temp_files::clean(&cache, SystemTime::now() + Duration::from_secs(100_000));
    assert_eq!(
        workspace::prepare(&app_data, PLUGIN, &pipeline.id).unwrap(),
        workspace
    );
    assert_eq!(fs::read_to_string(marker).unwrap(), "{}");
}

#[test]
fn workspace_json_selects_a_file_and_keeps_host_paths_out_of_reports() {
    let dir = TestDir::new();
    let host = StubHost::new(&dir.0, |_| {});
    let arms = State::default();
    let mut job = stub_job(build("small"));
    job.pipeline = workspace_pipeline();
    let proof = approved_click(&arms, &job.build);
    let RunResult::Done {
        steps,
        opened: true,
        ..
    } = job.run(&host, &proof).ok().unwrap()
    else {
        panic!("workspace output should open after the final step");
    };
    assert_eq!(steps[1].json["filed"], runner::REDACTED_PATH);
    assert_eq!(steps[2].json["formula"], "CX");
    let opened = host.opened.borrow();
    let file = opened.first().unwrap();
    let workspace =
        workspace::prepare(&host.app_data().unwrap(), PLUGIN, &job.pipeline.id).unwrap();
    assert!(file.starts_with(workspace));
    assert_eq!(file.file_name().unwrap(), "demo.CIF");
    assert_eq!(fs::read_to_string(file).unwrap(), "filed result");
}

#[test]
fn workspace_json_refuses_bad_reports_and_paths() {
    for (mode, expected) in [
        ("bad-json", "one bounded JSON value"),
        (
            "missing-field",
            "JSON field \"filed\" must contain a nonempty file path string",
        ),
        ("outside", "points outside the companion workspace"),
        (
            "wrong-extension",
            "does not have the declared file extension",
        ),
        ("no-file", "does not point to an existing file"),
        ("directory", "does not point to a regular file"),
    ] {
        let dir = TestDir::new();
        let host = StubHost::new(&dir.0, |_| {});
        let arms = State::default();
        let mut job = stub_job(build(mode));
        job.pipeline = workspace_pipeline();
        let proof = approved_click(&arms, &job.build);
        let Ended::Failed(RunCode::BadOutput, message, _) = ended(job.run(&host, &proof)) else {
            panic!("expected bad-output for {mode}");
        };
        assert!(message.contains(expected), "{mode}: {message}");
        assert!(host.opened.borrow().is_empty());
    }
}

#[test]
fn workspace_candidate_is_rechecked_before_opening() {
    let dir = TestDir::new();
    let host = StubHost::new(&dir.0, |_| {});
    let arms = State::default();
    let mut job = stub_job(build("small"));
    job.pipeline = workspace_pipeline();
    job.build.open_output = false;
    job.build.candidates = vec![super::super::wire::Candidate {
        input: job.build.input.take(),
        ..Default::default()
    }]
    .into();
    let workspace =
        workspace::prepare(&host.app_data().unwrap(), PLUGIN, &job.pipeline.id).unwrap();
    let proof = approved_click(&arms, &job.build);
    let Ok(RunResult::Candidates { candidates }) =
        job.run_candidates(&host, &proof, Instant::now() + Duration::from_secs(20))
    else {
        panic!("expected workspace candidate results");
    };
    assert!(matches!(
        candidates.as_slice(),
        [super::super::wire::CandidateResult::Done { index: 0, .. }]
    ));
    assert!(host.opened.borrow().is_empty());

    let filed = workspace.join("Filed results");
    let outside = dir.0.join("outside");
    fs::rename(&filed, &outside).unwrap();
    link_dir(&outside, &filed);
    let outputs = proof.0.take_candidate_outputs(0).ok().unwrap();
    assert!(outputs
        .open(&host, &proof, 0)
        .err()
        .unwrap()
        .contains("output changed"));
    assert!(host.opened.borrow().is_empty());
}

#[test]
fn workspace_output_and_workspace_folder_refuse_link_escape() {
    let dir = TestDir::new();
    let app_data = dir.0.join("data");
    let workspace = workspace::prepare(&app_data, PLUGIN, "build").unwrap();
    let outside = dir.0.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("escaped.cif"), "").unwrap();

    let redirected = workspace.join("redirected");
    link_dir(&outside, &redirected);
    assert!(
        workspace::output(&workspace, &redirected.join("escaped.cif"), Extension::Cif)
            .unwrap_err()
            .contains("link")
    );
    assert!(workspace::output(
        &workspace,
        &workspace.join("..").join("escaped.cif"),
        Extension::Cif
    )
    .unwrap_err()
    .contains("unsafe"));

    let other_app_data = dir.0.join("other-data");
    fs::create_dir(&other_app_data).unwrap();
    link_dir(&outside, &other_app_data.join("companion-workspaces"));
    assert!(workspace::prepare(&other_app_data, PLUGIN, "build").is_err());
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) {
    crate::local_engine::handoff_test_junction(&target.canonicalize().unwrap(), link).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_running_detection_matches_the_executable_path() {
    let running = std::env::current_exe().unwrap().canonicalize().unwrap();
    assert!(super::super::windows_process::is_running(&running));
    let directory = TestDir::new();
    let other = directory.0.join(running.file_name().unwrap());
    assert!(!super::super::windows_process::is_running(&other));
}

#[test]
fn companion_open_routes_running_and_cold_apps_without_shell_arguments() {
    let mac_app = Path::new("/Applications/Test App.app");
    let mac_file = Path::new("/Users/test/Filed results/My file.cif");
    let win_app = Path::new(r"C:\Program Files\Test App\test.exe");
    let win_file = Path::new(r"C:\Users\TEST~1\Filed results\My file.cif");
    for (running, mac_flag) in [(false, "--args"), (true, "--")] {
        let check = Cell::new(0);
        let is_running = || {
            check.set(check.get() + 1);
            running
        };
        assert_eq!(
            companion_open_command(Platform::Mac, mac_app, mac_app, mac_file, is_running),
            (
                PathBuf::from("/usr/bin/open"),
                vec![
                    "-a".into(),
                    mac_app.into(),
                    mac_flag.into(),
                    mac_file.into()
                ],
            )
        );
        assert_eq!(
            companion_open_command(Platform::Windows, win_app, win_app, win_file, is_running),
            (win_app.to_owned(), vec![win_file.into()])
        );
        assert_eq!(check.get(), 2);
    }
}
