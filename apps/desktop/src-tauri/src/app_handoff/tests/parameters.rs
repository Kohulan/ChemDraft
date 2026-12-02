use super::*;
use crate::app_handoff::{
    arming::MenuInvocation,
    endpoint::authorize_call,
    wire::{Candidate, CandidateResult, OpenResult, INPUT_BYTES},
};

fn parameterized() -> Value {
    let mut value = template();
    value.as_object_mut().unwrap().remove("combinations");
    value["parameters"] = json!([
        {"name": "repeat", "label": "Repeat", "pattern": "^(?:1x1x1|exit)$", "maxLength": 6}
    ]);
    value["steps"][1].as_object_mut().unwrap().remove("input");
    value["steps"][1]["inputs"] = json!([
        {"name": "nodeA", "extension": "xyz"}, {"name": "edge", "extension": "xyz"}
    ]);
    value["steps"][1]["args"][3] = json!("repeat={param.repeat}");
    value["steps"][1]["args"][5] = json!("edges={inputStem.edge}");
    value
}

fn candidate(value: &str) -> Candidate {
    serde_json::from_value(json!({
        "parameters": {"repeat": value},
        "inputs": {
            "edge": {"extension": "xyz", "text": XYZ},
            "nodeA": {"extension": "xyz", "text": XYZ}
        }
    }))
    .unwrap()
}

#[test]
fn parameters_and_placeholders_match_the_full_declared_value() {
    let manifest = parameterized();
    let pipeline: Pipeline = serde_json::from_value(manifest.clone()).unwrap();
    pipeline.validate().unwrap();
    pipeline
        .validate_candidate("", &candidate("1x1x1"))
        .unwrap();
    assert!(pipeline
        .validate_candidate("", &candidate("exit-x"))
        .is_err());
    let mut missing = candidate("1x1x1");
    missing.parameters = None;
    assert!(pipeline.validate_candidate("", &missing).is_err());
    let mut unknown = candidate("1x1x1");
    let values = unknown.parameters.as_mut().unwrap();
    values.remove("repeat");
    values.insert("topology".into(), "1x1x1".into());
    assert!(pipeline.validate_candidate("", &unknown).is_err());

    for argument in [
        "p{param.repeat}",
        "{param.repeat}x",
        "{param.unknown}",
        "{inputStem.nope}",
        "{inputStem}",
    ] {
        let mut invalid = manifest.clone();
        invalid["steps"][1]["args"][3] = json!(argument);
        assert!(
            serde_json::from_value::<Pipeline>(invalid)
                .unwrap()
                .validate()
                .is_err(),
            "{argument}"
        );
    }
    for pattern in ["a", "^(abc$", r"^abc\$"] {
        let mut invalid = manifest.clone();
        invalid["parameters"][0]["pattern"] = json!(pattern);
        assert!(
            serde_json::from_value::<Pipeline>(invalid)
                .unwrap()
                .validate()
                .is_err(),
            "{pattern}"
        );
    }
}

fn run_call(request: Value) -> Value {
    json!({
        "invocation": {"pluginId": PLUGIN, "commandId": COMMAND, "nonce": "0".repeat(32)},
        "method": "runCompanion",
        "request": request
    })
}

#[test]
fn named_inputs_are_portable_exact_and_byte_bounded() {
    let mut manifest = parameterized();
    for names in [["nodeA", "NODEA"], ["../node", "edge"], ["nul", "edge"]] {
        manifest["steps"][1]["inputs"][0]["name"] = json!(names[0]);
        manifest["steps"][1]["inputs"][1]["name"] = json!(names[1]);
        assert!(serde_json::from_value::<Pipeline>(manifest.clone())
            .unwrap()
            .validate()
            .is_err());
    }
    let mut request = json!({"appId": APP_ID, "pipeline": "mofBuild", "inputs": {
        "edge": {"extension": "xyz", "text": "é".repeat(INPUT_BYTES / 2)},
        "node": {"extension": "xyz", "text": "a".repeat(INPUT_BYTES)},
    }});
    assert!(Call::parse(run_call(request.clone())).is_ok());
    request["inputs"]["another"] = json!({"extension": "xyz", "text": "x"});
    assert!(Call::parse(run_call(request.clone())).is_err());
    request["inputs"].as_object_mut().unwrap().remove("another");
    request["inputs"]["node"]["text"] = json!("a".repeat(INPUT_BYTES + 1));
    assert!(Call::parse(run_call(request)).is_err());

    let dir = TestDir::new();
    let files = TempFiles::new(&dir.0, PLUGIN).unwrap();
    let data = candidate("1x1x1");
    files
        .write_named_inputs(data.inputs.as_ref().unwrap())
        .unwrap();
    assert_eq!(
        fs::read_to_string(files.root.join("nodeA.xyz")).unwrap(),
        XYZ
    );
    assert_eq!(
        fs::read_to_string(files.root.join("edge.xyz")).unwrap(),
        XYZ
    );
    assert_eq!(fs::read_dir(&files.root).unwrap().count(), 2);
    let mut missing = data;
    missing.inputs.as_mut().unwrap().remove("edge");
    let pipeline: Pipeline = serde_json::from_value(parameterized()).unwrap();
    assert!(pipeline.validate_candidate("", &missing).is_err());
}

#[test]
fn candidate_confirmation_lists_every_choice_in_one_message() {
    let pipeline: Pipeline = serde_json::from_value(parameterized()).unwrap();
    let message = dialogs::build_confirmation(
        &pipeline,
        "",
        &[candidate("exit"), candidate("1x1x1")],
        &[None, None],
        &[],
        None,
        true,
    );
    assert!(message.contains("Candidate 1\nInput files: edge.xyz, nodeA.xyz\nRepeat: exit"));
    assert!(message.contains("Candidate 2\nInput files: edge.xyz, nodeA.xyz\nRepeat: 1x1x1"));
}

fn assistant_call(invocation: &MenuInvocation) -> Value {
    json!({
        "invocation": invocation,
        "method": "sendFile",
        "request": {"appId": APP_ID, "fileName": "drawing", "extension": "xyz", "text": XYZ}
    })
}

#[test]
fn assistant_requires_a_live_exact_host_token_and_a_confirmed_box() {
    let state = State::default();
    let now = Instant::now();
    let mut invocation = state
        .arm_assistant(PLUGIN, "request-one", "invocation-one", now, || false)
        .unwrap();
    assert!(authorize_call(&State::default(), assistant_call(&invocation), now).is_err());
    let old = std::mem::replace(
        &mut invocation.command_id,
        "assistant:invocation-two".into(),
    );
    assert!(authorize_call(&state, assistant_call(&invocation), now).is_err());
    invocation.command_id = old;
    assert!(authorize_call(
        &state,
        assistant_call(&invocation),
        now + Duration::from_secs(600)
    )
    .is_err());
    let proof = authorize_call(&state, assistant_call(&invocation), now)
        .unwrap()
        .submission
        .unwrap();
    assert!(proof.approve_assistant().is_err());
    assert!(proof.launch(|| ()).is_err());
    proof.show_box().unwrap();
    assert!(proof.launch(|| ()).is_err());
    proof.approve_assistant().unwrap();
    assert!(proof.launch(|| ()).is_ok());
    state.end_assistant_request("request-one");
    assert!(proof.assert_used().is_err());
    assert!(authorize_call(&state, assistant_call(&invocation), now).is_err());
}

fn candidate_job() -> BuildJob {
    let mut approved = build("");
    approved.input = None;
    approved.open_output = false;
    approved.candidates = vec![candidate("exit"), candidate("1x1x1")].into();
    let mut job = stub_job(approved);
    job.pipeline = serde_json::from_value(parameterized()).unwrap();
    job.pipeline.validate().unwrap();
    job
}

#[test]
fn batch_preflights_once_continues_after_failure_and_opens_only_once() {
    let dir = TestDir::new();
    let host = StubHost::new(&dir.0, |_| {});
    let state = State::default();
    let job = candidate_job();
    let proof = approved_click(&state, &job.build);
    let result = job.run_candidates(&host, &proof, Instant::now() + Duration::from_secs(20));
    let Ok(RunResult::Candidates { candidates }) = result else {
        panic!("expected candidate results")
    };
    assert!(matches!(
        &candidates[0],
        CandidateResult::Failed { index: 0, .. }
    ));
    assert!(matches!(
        &candidates[1],
        CandidateResult::Done { index: 1, .. }
    ));
    assert_eq!(
        *host.spawned.borrow(),
        ["capabilities", "run", "run", "inspect"]
    );
    assert!(host.opened.borrow().is_empty());
    let outputs = proof.0.take_candidate_outputs().ok().unwrap();
    assert!(matches!(
        outputs.open(&host, &proof, 1).unwrap(),
        OpenResult::Opened
    ));
    assert_eq!(host.opened.borrow().len(), 1);
    assert!(proof.0.take_candidate_outputs().is_err());
}

#[test]
fn batch_total_deadline_prevents_launches_after_preflight() {
    let dir = TestDir::new();
    // An already-ended budget, including preflight, does not launch any process.
    let host = StubHost::new(&dir.0, |_| {});
    let state = State::default();
    let job = candidate_job();
    let proof = approved_click(&state, &job.build);
    let result = job.run_candidates(&host, &proof, Instant::now());
    assert!(
        matches!(result, Err(JobError::Failed(failure, _)) if failure.code == RunCode::Timeout)
    );
    assert!(host.spawned.borrow().is_empty());
}
