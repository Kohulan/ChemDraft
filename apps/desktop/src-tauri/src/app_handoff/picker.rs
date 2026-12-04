use super::{command_line::Platform, identity};
use std::path::PathBuf;
#[cfg(any(target_os = "macos", windows, test))]
use std::time::Duration;
use tauri::WebviewWindow;
use tokio::sync::oneshot;

#[cfg(any(target_os = "macos", windows))]
const SETUP_PICKER_TIMEOUT: Duration = Duration::from_secs(240);
type Picked = Result<Option<PathBuf>, String>;

#[cfg(any(target_os = "macos", windows))]
type Answer = oneshot::Sender<Picked>;

#[cfg(any(target_os = "macos", windows))]
#[derive(Default)]
struct PickerWindow {
    handle: Option<usize>,
    dismissed: bool,
}

pub(super) async fn pick(
    window: &WebviewWindow,
    platform: Platform,
    purpose: String,
    cancelled: Option<oneshot::Receiver<()>>,
) -> Picked {
    let picked = platform_pick(window, purpose, cancelled).await?;
    if picked
        .as_ref()
        .is_some_and(|path| !identity::valid_pick(platform, path))
    {
        return Err(match platform {
            Platform::Mac => "Choose the destination's .app bundle.",
            Platform::Windows => "Choose the destination's .exe file in its install folder. Shortcuts and scripts are unsupported.",
        }.into());
    }
    Ok(picked)
}

#[cfg(any(target_os = "macos", windows, test))]
pub(super) async fn wait_for_pick(
    mut answer: oneshot::Receiver<Picked>,
    cancelled: Option<oneshot::Receiver<()>>,
    timeout: Duration,
    dismiss: impl FnOnce(),
) -> Picked {
    if let Some(mut cancelled) = cancelled {
        let error = tokio::select! {
            biased;
            _ = &mut cancelled => "This app chooser does not belong to an active plugin setup.",
            _ = tokio::time::sleep(timeout) => "The app picker timed out. In Plugins, run setup again.",
            result = &mut answer => return result.map_err(|_| "The app picker closed unexpectedly.")?,
        };
        // Wait for the platform to close before replying. Even if the user selected
        // something at the deadline, the timeout branch can never return that choice to save.
        dismiss();
        let _ = answer.await;
        return Err(error.into());
    }
    answer
        .await
        .map_err(|_| "The app picker closed unexpectedly.")?
}

#[cfg(target_os = "macos")]
async fn platform_pick(
    window: &WebviewWindow,
    purpose: String,
    cancelled: Option<oneshot::Receiver<()>>,
) -> Picked {
    use block2::RcBlock;
    use objc2::{rc::Retained, MainThreadMarker};
    use objc2_app_kit::{NSModalResponseCancel, NSModalResponseOK, NSOpenPanel, NSWindow};
    use objc2_foundation::{NSArray, NSString, NSURL};
    use std::{
        cell::RefCell,
        sync::{Arc, Mutex},
    };

    let (tx, rx) = tokio::sync::oneshot::channel();
    let picker = Arc::new(Mutex::new(PickerWindow::default()));
    let presented = picker.clone();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let (Some(main), Ok(raw_owner)) = (MainThreadMarker::new(), owner.ns_window()) else {
                let _ = tx.send(Err("The native app picker has no document owner.".into()));
                return;
            };
            // The document and panel are AppKit windows on the main thread.
            let owner = unsafe { &*raw_owner.cast::<NSWindow>() };
            let panel = NSOpenPanel::openPanel(main);
            panel.setMessage(Some(&NSString::from_str(&picker_title(&purpose))));
            panel.setDirectoryURL(Some(&NSURL::fileURLWithPath_isDirectory(
                &NSString::from_str("/Applications"),
                true,
            )));
            panel.setCanChooseFiles(true);
            panel.setCanChooseDirectories(false);
            // Match the existing file dialog's extension filter without adding another framework.
            #[allow(deprecated)]
            panel.setAllowedFileTypes(Some(&NSArray::from_retained_slice(&[NSString::from_str(
                "app",
            )])));
            {
                let mut state = presented.lock().unwrap();
                if state.dismissed {
                    let _ = tx.send(Ok(None));
                    return;
                }
                state.handle = Some(Retained::as_ptr(&panel) as usize);
            }
            let answer: RefCell<Option<Answer>> = RefCell::new(Some(tx));
            let picked_panel = panel.clone();
            let completed = RcBlock::new(move |response| {
                presented.lock().unwrap().handle = None;
                picked_panel.orderOut(None);
                let result = if response == NSModalResponseOK {
                    picked_panel
                        .URL()
                        .and_then(|url| url.path())
                        .map(|path| Some(PathBuf::from(path.to_string())))
                        .ok_or_else(|| "Choose a local .app bundle.".into())
                } else if response == NSModalResponseCancel {
                    Ok(None)
                } else {
                    Err("The native app picker could not open.".into())
                };
                if let Some(answer) = answer.borrow_mut().take() {
                    let _ = answer.send(result);
                }
            });
            panel.beginSheetModalForWindow_completionHandler(owner, &completed);
        })
        .map_err(|error| error.to_string())?;
    wait_for_pick(rx, cancelled, SETUP_PICKER_TIMEOUT, || {
        picker.lock().unwrap().dismissed = true;
        let owner = window.clone();
        let _ = window.run_on_main_thread(move || {
            let id = picker.lock().unwrap().handle;
            if let (Some(id), Ok(raw_owner)) = (id, owner.ns_window()) {
                let owner = unsafe { &*raw_owner.cast::<NSWindow>() };
                // Match this picker among the visible and queued sheets.
                if let Some(sheet) = owner
                    .sheets()
                    .to_vec()
                    .into_iter()
                    .find(|sheet| Retained::as_ptr(sheet) as usize == id)
                {
                    owner.endSheet_returnCode(&sheet, NSModalResponseCancel);
                }
            }
        });
    })
    .await
}

#[cfg(windows)]
async fn platform_pick(
    window: &WebviewWindow,
    purpose: String,
    cancelled: Option<oneshot::Receiver<()>>,
) -> Picked {
    use std::{
        ffi::OsString,
        os::windows::ffi::OsStringExt,
        ptr,
        sync::{Arc, Mutex},
    };
    use windows_sys::Win32::UI::{
        Controls::Dialogs::*,
        Shell::{SHGetFolderPathW, CSIDL_PROGRAMS},
        WindowsAndMessaging::{PostMessageW, WM_CLOSE},
    };
    let picker = Arc::new(Mutex::new(PickerWindow::default()));
    let presented = picker.clone();
    let owner = window.clone();
    let pick = move || {
        if presented.lock().unwrap().dismissed {
            return Ok(None);
        }
        let mut directory = [0u16; 260];
        let mut file = vec![0u16; 32768];
        let filter: Vec<u16> = "Applications (*.exe)\0*.exe\0\0".encode_utf16().collect();
        let title: Vec<u16> = picker_title(&purpose)
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let hwnd = owner
            .hwnd()
            .map_err(|_| "The native app picker has no document owner.")?
            .0;
        // OFN_NODEREFERENCELINKS preserves the picked .lnk, which the host rejects after the picker.
        unsafe {
            let directory_ok = SHGetFolderPathW(
                hwnd.cast(),
                CSIDL_PROGRAMS as i32,
                ptr::null_mut(),
                0,
                directory.as_mut_ptr(),
            ) >= 0;
            let mut dialog = OPENFILENAMEW {
                lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
                hwndOwner: hwnd.cast(),
                lpstrFilter: filter.as_ptr(),
                lpstrFile: file.as_mut_ptr(),
                nMaxFile: file.len() as u32,
                lpstrInitialDir: if directory_ok {
                    directory.as_ptr()
                } else {
                    ptr::null()
                },
                lpstrTitle: title.as_ptr(),
                Flags: OFN_EXPLORER
                    | OFN_FILEMUSTEXIST
                    | OFN_PATHMUSTEXIST
                    | OFN_NOCHANGEDIR
                    | OFN_NODEREFERENCELINKS
                    | OFN_ENABLEHOOK,
                lCustData: Arc::as_ptr(&presented) as isize,
                lpfnHook: Some(picker_hook),
                ..Default::default()
            };
            if GetOpenFileNameW(&mut dialog) == 0 {
                return if CommDlgExtendedError() == 0 {
                    Ok(None)
                } else {
                    Err("The native app picker could not open.".into())
                };
            }
        }
        let end = file
            .iter()
            .position(|ch| *ch == 0)
            .ok_or("The app picker returned an invalid path.")?;
        Ok(Some(PathBuf::from(OsString::from_wide(&file[..end]))))
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            if !tx.is_closed() {
                let _ = tx.send(pick());
            }
        })
        .map_err(|error| error.to_string())?;
    wait_for_pick(rx, cancelled, SETUP_PICKER_TIMEOUT, || {
        let mut state = picker.lock().unwrap();
        state.dismissed = true;
        if let Some(hwnd) = state.handle {
            // The common dialog pumps messages while the main thread is in GetOpenFileNameW.
            unsafe { PostMessageW(hwnd as _, WM_CLOSE, 0, 0) };
        }
    })
    .await
}

#[cfg(windows)]
unsafe extern "system" fn picker_hook(
    hook: windows_sys::Win32::Foundation::HWND,
    message: u32,
    _wparam: usize,
    lparam: isize,
) -> usize {
    use std::sync::Mutex;
    use windows_sys::Win32::UI::{Controls::Dialogs::OPENFILENAMEW, WindowsAndMessaging::*};
    match message {
        WM_INITDIALOG => {
            // Explorer-style hooks run in a child dialog. lParam is the original
            // OPENFILENAMEW, and lCustData stays alive until GetOpenFileNameW returns.
            let data = unsafe { (*(lparam as *const OPENFILENAMEW)).lCustData };
            unsafe { SetWindowLongPtrW(hook, GWLP_USERDATA, data) };
            let picker = unsafe { &*(data as *const Mutex<PickerWindow>) };
            let mut state = picker.lock().unwrap();
            let dialog = unsafe { GetParent(hook) };
            state.handle = Some(dialog as usize);
            if state.dismissed {
                unsafe { PostMessageW(dialog, WM_CLOSE, 0, 0) };
            }
        }
        WM_DESTROY => {
            let data = unsafe { GetWindowLongPtrW(hook, GWLP_USERDATA) };
            if data != 0 {
                let picker = unsafe { &*(data as *const Mutex<PickerWindow>) };
                picker.lock().unwrap().handle = None;
            }
        }
        _ => {}
    }
    0
}

#[cfg(any(target_os = "macos", windows))]
fn picker_title(purpose: &str) -> String {
    if purpose.is_empty() {
        "Choose an app".into()
    } else {
        format!("Choose an app — {purpose}")
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn platform_pick(
    _window: &WebviewWindow,
    _purpose: String,
    _cancelled: Option<oneshot::Receiver<()>>,
) -> Picked {
    Err("The handoff app picker is available on macOS and Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_choice_that_wins_the_deadline_is_returned_without_dismissing() {
        let (_setup, cancelled) = oneshot::channel();
        let (answer, reply) = oneshot::channel();
        let choice = PathBuf::from("Chosen app");
        answer.send(Ok(Some(choice.clone()))).unwrap();
        let picked = wait_for_pick(reply, Some(cancelled), Duration::from_secs(60), || {
            panic!("picker dismissed after a choice");
        })
        .await
        .unwrap();
        assert_eq!(picked, Some(choice));
    }
}
