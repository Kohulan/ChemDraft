use super::*;
use crate::app_handoff::{dialogs::NativeAnswer, endpoint::resolve_consent};

fn submission(state: &State, assistant: bool) -> Submission {
    let now = Instant::now();
    let arm = if assistant {
        let invocation = state
            .arm_assistant(
                PLUGIN,
                "request-one",
                "build_framework-invocation-one",
                now,
                Duration::from_secs(600),
                || false,
            )
            .unwrap();
        state.for_call(&invocation, now, true).unwrap()
    } else {
        state.arm(PLUGIN, COMMAND, now).unwrap()
    };
    arm.submit(now).unwrap()
}

#[test]
fn remembered_assistant_approval_cannot_carry_over_to_another_submission() {
    let state = State::default();
    let proof = submission(&state, true);
    let arm = proof.0.clone();
    proof.approve_assistant(true).unwrap();
    drop(proof);
    assert!(arm.submit(Instant::now()).is_err());
}

#[tokio::test]
async fn unchecked_answers_ask_again_and_allow_only_the_current_invocation() {
    for build in [false, true] {
        let dir = TestDir::new();
        let store = Store::new(&dir.0);
        let app_id = store.pick(PLUGIN, stored_target(false), |_| None).unwrap();
        let target = stored_target(build);
        let operation = build.then_some("mofBuild");
        for allowed in [true, false, true] {
            let state = State::default();
            let proof = submission(&state, true);
            let entry = store.get(PLUGIN, &app_id, operation).unwrap().unwrap();
            let result = resolve_consent(
                &store,
                &proof,
                entry,
                &target,
                "digest".into(),
                INSTALL_ID,
                async {
                    let _dialog = state.begin_confirmation(PLUGIN, &proof)?;
                    Ok(NativeAnswer {
                        allowed,
                        remember: false,
                    })
                },
            )
            .await
            .unwrap();
            assert_eq!(result.is_some(), allowed);
            if let Some(grant) = result {
                assert!(store
                    .with_authorization(&grant, |_| proof.launch(|| ()))
                    .unwrap()
                    .unwrap()
                    .is_ok());
            }
            assert!(store.list().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn matching_assistant_and_menu_runs_reuse_the_checked_decision_until_revoked() {
    for (build, allowed) in [(true, true), (false, true), (true, false), (false, false)] {
        let dir = TestDir::new();
        let store = Store::new(&dir.0);
        let app_id = store.pick(PLUGIN, stored_target(false), |_| None).unwrap();
        let target = stored_target(build);
        let operation = build.then_some("mofBuild");
        let get = || store.get(PLUGIN, &app_id, operation).unwrap().unwrap();
        let state = State::default();
        let proof = submission(&state, true);
        let result = resolve_consent(
            &store,
            &proof,
            get(),
            &target,
            "digest".into(),
            INSTALL_ID,
            async {
                let _dialog = state.begin_confirmation(PLUGIN, &proof)?;
                Ok(NativeAnswer {
                    allowed,
                    remember: true,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(result.is_some(), allowed);

        let listing = store.list().unwrap();
        let [ListedConsent::Operation(saved)] = listing.as_slice() else {
            panic!("the checked decision was not listed");
        };
        let summary = json!(super::super::endpoint::ConsentSummary::new(
            saved.clone(),
            Some(INSTALL_ID)
        ));
        assert_eq!(
            summary["status"],
            if allowed { "allowed" } else { "refused" }
        );
        assert_eq!(summary["pipeline"], json!(operation));
        for assistant in [true, false] {
            let state = State::default();
            let proof = submission(&state, assistant);
            let result = resolve_consent(
                &store,
                &proof,
                get(),
                &target,
                "digest".into(),
                INSTALL_ID,
                async {
                    panic!("a matching decision should skip the dialog");
                },
            )
            .await;
            if allowed {
                let grant = result.unwrap().unwrap();
                assert!(store
                    .with_authorization(&grant, |_| proof.launch(|| ()))
                    .unwrap()
                    .unwrap()
                    .is_ok());
            } else {
                assert!(result.err().unwrap().contains("App handoff consents"));
                assert!(store
                    .with_grant(saved, |_| panic!("a remembered refusal authorized launch"))
                    .unwrap()
                    .is_none());
                if assistant {
                    assert!(proof
                        .launch(|| panic!("a remembered assistant refusal launched"))
                        .is_err());
                }
            }
        }

        store.revoke(PLUGIN, &saved.consent_id()).unwrap();
        let state = State::default();
        let proof = submission(&state, true);
        let prompted = Cell::new(false);
        let result = resolve_consent(
            &store,
            &proof,
            get(),
            &target,
            "digest".into(),
            INSTALL_ID,
            async {
                prompted.set(true);
                Ok(NativeAnswer::default())
            },
        )
        .await
        .unwrap();
        assert!(prompted.get());
        assert!(result.is_none());
    }
}

#[tokio::test]
async fn changed_identity_pipeline_and_legacy_automatic_approval_all_ask_again() {
    let dir = TestDir::new();
    let store = Store::new(&dir.0);
    let (send, build) = allow_send_and_build(&store);
    let operation = build.pipeline.as_deref();
    let mut changed_main = stored_target(false);
    changed_main.identity.main =
        serde_json::from_value(json!({"path": "test-app", "sha256": "d".repeat(64)})).unwrap();
    let changed_id = store.pick(PLUGIN, changed_main, |_| None).unwrap();
    assert_ne!(APP_ID, changed_id);
    let mut replacement = stored_target(true);
    replacement.identity.main =
        serde_json::from_value(json!({"path": "test-app", "sha256": "d".repeat(64)})).unwrap();

    let legacy_id = "fedcba9876543210fedcba9876543210";
    let mut legacy = json!(send);
    legacy["appId"] = json!(legacy_id);
    legacy["consentTextVersion"] = json!(1);
    store
        .insert(serde_json::from_value(legacy).unwrap())
        .unwrap();

    for (app_id, operation, target, digest) in [
        (
            changed_id.as_str(),
            operation,
            replacement,
            build.template_digest.as_str(),
        ),
        (
            APP_ID,
            Some("differentBuild"),
            stored_target(true),
            build.template_digest.as_str(),
        ),
        (APP_ID, operation, stored_target(true), "changed-digest"),
        (
            legacy_id,
            None,
            stored_target(false),
            send.template_digest.as_str(),
        ),
    ] {
        let state = State::default();
        let proof = submission(&state, true);
        let entry = store.get(PLUGIN, app_id, operation).unwrap().unwrap();
        let prompted = Cell::new(false);
        let result = resolve_consent(
            &store,
            &proof,
            entry,
            &target,
            digest.into(),
            INSTALL_ID,
            async {
                prompted.set(true);
                Ok(NativeAnswer::default())
            },
        )
        .await
        .unwrap();
        assert!(prompted.get());
        assert!(result.is_none());
    }
}
