use super::{
    windows_template::{template, WARNING_ICON},
    Answer, NativePrompt,
};
use std::{
    cell::Cell,
    ptr::{null, null_mut},
    sync::{Arc, Mutex},
    thread,
};
use tauri::WebviewWindow;
use tokio::sync::watch;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        HiDpi::{
            GetDpiForWindow, GetSystemMetricsForDpi, GetWindowDpiAwarenessContext,
            SetThreadDpiAwarenessContext,
        },
        Input::KeyboardAndMouse::SetFocus,
        WindowsAndMessaging::*,
    },
};

// DialogBox disables the owner until it returns. Serialize our boxes so one cannot re-enable
// the document while another still needs it disabled. Only dialog workers take this lock.
static MODAL: Mutex<()> = Mutex::new(());

pub(super) fn show(
    window: &WebviewWindow,
    prompt: NativePrompt,
    invalidated: watch::Receiver<bool>,
    answer: Answer,
) -> Result<impl FnOnce(), String> {
    let owner = window.clone();
    let hwnd = Arc::new(Mutex::new(0usize));
    let published = hwnd.clone();
    // DialogBox runs its own message loop. Running it from a tao event handler would prevent
    // tao from dispatching further events until the dialog closes.
    thread::Builder::new()
        .name("app-handoff-confirmation".into())
        .spawn(move || {
            let result = show_modal(&owner, prompt, published, invalidated);
            let _ = answer.send(result);
        })
        .map_err(|error| format!("Could not start the app handoff confirmation: {error}"))?;
    Ok(move || {
        let hwnd = hwnd.lock().unwrap();
        if *hwnd != 0 {
            // WM_NCDESTROY clears this under the same lock, so it cannot target a later dialog.
            unsafe { PostMessageW(*hwnd as HWND, WM_CLOSE, 0, 0) };
        }
    })
}

fn show_modal(
    owner: &WebviewWindow,
    prompt: NativePrompt,
    hwnd: Arc<Mutex<usize>>,
    invalidated: watch::Receiver<bool>,
) -> Result<bool, String> {
    let _modal = MODAL.lock().unwrap();
    if *invalidated.borrow() {
        return Ok(false);
    }
    let parent = owner
        .hwnd()
        .map_err(|_| "The confirmation has no document window.")?
        .0
        .cast();
    if *invalidated.borrow() {
        return Ok(false);
    }
    let dialog = Dialog {
        hwnd,
        invalidated,
        icon: Cell::new(null_mut()),
    };
    let template = template(&prompt);
    // The template is DWORD-aligned. The modal call owns the HWND on this thread and borrows
    // the template and dialog state through WM_NCDESTROY.
    let result = unsafe {
        SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(parent));
        DialogBoxIndirectParamW(
            GetModuleHandleW(null()),
            template.as_ptr().cast(),
            parent,
            Some(dialog_proc),
            (&dialog as *const Dialog) as LPARAM,
        )
    };
    let icon = dialog.icon.get();
    if !icon.is_null() {
        unsafe { DestroyIcon(icon) };
    }
    if result == -1 {
        Err("Windows could not open the app handoff confirmation.".into())
    } else {
        Ok(result == IDOK as isize)
    }
}

struct Dialog {
    hwnd: Arc<Mutex<usize>>,
    invalidated: watch::Receiver<bool>,
    icon: Cell<HICON>,
}

fn set_warning_icon(hwnd: HWND, dialog: &Dialog, dpi: u32) {
    // Load at the dialog monitor's icon size. The dialog owns this non-shared icon.
    unsafe {
        let icon = LoadImageW(
            null_mut(),
            IDI_WARNING,
            IMAGE_ICON,
            GetSystemMetricsForDpi(SM_CXICON, dpi),
            GetSystemMetricsForDpi(SM_CYICON, dpi),
            0,
        );
        if !icon.is_null() {
            let control = GetDlgItem(hwnd, WARNING_ICON.into());
            SendMessageW(control, STM_SETICON, icon as WPARAM, 0);
            let previous = dialog.icon.replace(icon);
            if !previous.is_null() {
                DestroyIcon(previous);
            }
        }
    }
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
                set_warning_icon(hwnd, dialog, unsafe { GetDpiForWindow(hwnd) });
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
        WM_DPICHANGED => {
            let data = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
            if data != 0 {
                let dialog = unsafe { &*(data as *const Dialog) };
                set_warning_icon(hwnd, dialog, (wparam & 0xffff) as u32);
            }
            0 // Let the dialog manager scale and position the controls.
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
