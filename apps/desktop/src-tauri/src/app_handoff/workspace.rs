use super::{temp_files, wire::Extension};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

pub(super) fn prepare(app_data: &Path, plugin_id: &str, companion_id: &str) -> io::Result<PathBuf> {
    if !super::plugin_id_valid(plugin_id) || !super::wire::id(companion_id) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    fs::create_dir_all(app_data)?;
    let mut directory = app_data.canonicalize()?;
    // A fixed-length component preserves exact ID identity on case-insensitive filesystems and
    // avoids Windows device names and long manifest IDs.
    let mut hash = Sha256::new();
    hash.update(plugin_id);
    hash.update([0]);
    hash.update(companion_id);
    let key = format!("{:x}", hash.finalize());
    for component in ["companion-workspaces", &key] {
        directory.push(component);
        match temp_files::private_dir(&directory, false) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        temp_files::safe_dir(&directory)?;
        if directory.canonicalize()? != directory {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(directory)
}

pub(super) fn output(
    directory: &Path,
    path: &Path,
    extension: Extension,
) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() {
        return Err("must be an absolute file path");
    }
    // Anchor the reported path before touching the filesystem. In particular, an unrelated UNC
    // path from Windows stdout must never cause a network lookup.
    let relative =
        relative_path(directory, path).ok_or("points outside the companion workspace")?;
    if !relative.components().all(|component| {
        matches!(component, Component::Normal(name) if name.to_str().is_some_and(|name| {
            !name.chars().any(temp_files::unsafe_name_char)
                && !(cfg!(windows) && (name.ends_with(['.', ' ']) || temp_files::reserved_name(name)))
        }))
    }) {
        return Err("contains an unsafe path component");
    }
    if !is_current(directory) {
        return Err("could not be checked because the companion workspace changed");
    }
    let file =
        temp_files::plain_path(directory, relative, false).map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => "does not point to an existing file",
            io::ErrorKind::PermissionDenied => {
                "uses a link or an inaccessible path in the companion workspace"
            }
            _ => "does not point to a regular file in the companion workspace",
        })?;
    if !file
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension.as_str()))
    {
        return Err("does not have the declared file extension");
    }
    Ok(file)
}

pub(super) fn is_current(directory: &Path) -> bool {
    temp_files::safe_dir(directory).is_ok()
        && directory.canonicalize().is_ok_and(|path| path == directory)
}

#[cfg(windows)]
use super::windows_process::relative_path;

#[cfg(not(windows))]
fn relative_path<'a>(directory: &Path, path: &'a Path) -> Option<&'a Path> {
    path.strip_prefix(directory).ok()
}
