use super::{Answer, NativePrompt};
use std::{
    ptr::null,
    sync::{Arc, Mutex},
};
use tauri::WebviewWindow;
use tokio::sync::watch;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    System::{LibraryLoader::GetModuleHandleW, SystemServices::SS_NOPREFIX},
    UI::{Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
};

pub(super) fn show(
    window: &WebviewWindow,
    prompt: NativePrompt,
    invalidated: watch::Receiver<bool>,
    answer: Answer,
) -> Result<impl FnOnce(), String> {
    let owner = window.clone();
    let hwnd = Arc::new(Mutex::new(0usize));
    let dialog = Dialog {
        hwnd: hwnd.clone(),
        invalidated,
    };
    window
        .run_on_main_thread(move || {
            let result = owner
                .hwnd()
                .map_err(|_| "The confirmation has no document window.".to_owned())
                .and_then(|parent| {
                    if *dialog.invalidated.borrow() {
                        return Ok(false);
                    }
                    let template = template(&prompt);
                    // The template is DWORD-aligned. The modal call borrows it and `dialog` until the
                    // dialog is destroyed, including during all calls to dialog_proc.
                    let result = unsafe {
                        DialogBoxIndirectParamW(
                            GetModuleHandleW(null()),
                            template.as_ptr().cast(),
                            parent.0.cast(),
                            Some(dialog_proc),
                            (&dialog as *const Dialog) as LPARAM,
                        )
                    };
                    if result == -1 {
                        Err("Windows could not open the app handoff confirmation.".into())
                    } else {
                        Ok(result == IDOK as isize)
                    }
                });
            let _ = answer.send(result);
        })
        .map_err(|error| error.to_string())?;
    Ok(move || {
        let hwnd = hwnd.lock().unwrap();
        if *hwnd != 0 {
            // WM_NCDESTROY clears this under the same lock, so it cannot target a later dialog.
            unsafe { PostMessageW(*hwnd as HWND, WM_CLOSE, 0, 0) };
        }
    })
}

struct Dialog {
    hwnd: Arc<Mutex<usize>>,
    invalidated: watch::Receiver<bool>,
}

unsafe extern "system" fn dialog_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> isize {
    match message {
        WM_INITDIALOG => {
            let dialog = unsafe { &*(lparam as *const Dialog) };
            unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, lparam) };
            *dialog.hwnd.lock().unwrap() = hwnd as usize;
            if *dialog.invalidated.borrow() {
                unsafe { EndDialog(hwnd, IDCANCEL as isize) };
            } else {
                unsafe { SetFocus(GetDlgItem(hwnd, IDCANCEL)) };
            }
            0 // The dialog procedure chose the initial focus.
        }
        WM_COMMAND if (wparam >> 16) as u32 == BN_CLICKED => {
            let id = (wparam & 0xffff) as i32;
            if matches!(id, IDOK | IDCANCEL) {
                unsafe { EndDialog(hwnd, id as isize) };
                return 1;
            }
            0
        }
        WM_CLOSE => {
            unsafe { EndDialog(hwnd, IDCANCEL as isize) };
            1
        }
        WM_NCDESTROY => {
            let data = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
            if data != 0 {
                let dialog = unsafe { &*(data as *const Dialog) };
                *dialog.hwnd.lock().unwrap() = 0;
            }
            0
        }
        _ => 0,
    }
}

// A standard native dialog with a fixed-height multiline edit control. Task Dialog expanded
// information grows with its content, so use a read-only scrollable control for long disclosures.
fn template(prompt: &NativePrompt) -> Vec<u32> {
    const STATIC: u16 = 0x0082;
    const EDIT: u16 = 0x0081;
    const BUTTON: u16 = 0x0080;
    let details = !prompt.details.is_empty();
    let bottom = if details { 189 } else { 63 };
    let mut words = Vec::new();
    dword(
        &mut words,
        WS_POPUP | WS_CAPTION | WS_SYSMENU | (DS_CENTER | DS_SETFONT | DS_MODALFRAME) as u32,
    );
    dword(&mut words, 0); // extended style
    words.extend([if details { 5 } else { 3 }, 0, 0, 300, bottom + 26, 0, 0]);
    string(&mut words, &prompt.title);
    words.push(9); // point size, then the shell's UI font
    string(&mut words, "Segoe UI");

    control(
        &mut words,
        STATIC,
        u16::MAX,
        [12, 11, 276, 48],
        SS_NOPREFIX,
        &prompt.message,
    );
    if details {
        control(
            &mut words,
            STATIC,
            u16::MAX,
            [12, 60, 276, 10],
            SS_NOPREFIX,
            "Details",
        );
        // EDIT uses CRLF for its line breaks.
        control(
            &mut words,
            EDIT,
            100,
            [12, 73, 276, 109],
            WS_BORDER
                | WS_VSCROLL
                | WS_TABSTOP
                | (ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY) as u32,
            &prompt.details.replace('\n', "\r\n"),
        );
    }
    control(
        &mut words,
        BUTTON,
        IDCANCEL as u16,
        [232, bottom, 56, 16],
        WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
        "Cancel",
    );
    control(
        &mut words,
        BUTTON,
        IDOK as u16,
        [168, bottom, 56, 16],
        WS_TABSTOP,
        prompt.allow,
    );
    if !words.len().is_multiple_of(2) {
        words.push(0);
    }
    words
        .chunks_exact(2)
        .map(|pair| u32::from(pair[0]) | (u32::from(pair[1]) << 16))
        .collect()
}

fn control(words: &mut Vec<u16>, class: u16, id: u16, bounds: [u16; 4], style: u32, title: &str) {
    if !words.len().is_multiple_of(2) {
        words.push(0);
    }
    dword(words, WS_CHILD | WS_VISIBLE | style);
    dword(words, 0); // extended style
    words.extend(bounds);
    words.extend([id, u16::MAX, class]);
    string(words, title);
    words.push(0); // no creation data
}

fn dword(words: &mut Vec<u16>, value: u32) {
    words.extend([value as u16, (value >> 16) as u16]);
}

fn string(words: &mut Vec<u16>, text: &str) {
    words.extend(text.encode_utf16().filter(|unit| *unit != 0).chain(Some(0)));
}
