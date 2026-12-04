use super::{
    temp_files,
    wire::{
        combination_value, id, input_name, optional, parameter_name, parameter_value, Candidate,
        Extension, NamedInputExtension, Parameters, MAX_NAMED_INPUTS, MAX_PARAMETERS,
    },
};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Platform {
    Mac,
    Windows,
}

impl Platform {
    pub(super) fn current() -> Result<Self, String> {
        if cfg!(target_os = "macos") {
            Ok(Self::Mac)
        } else if cfg!(windows) {
            Ok(Self::Windows)
        } else {
            Err("App handoff is available on macOS and Windows.".into())
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pipeline {
    pub id: String,
    tool: Tool,
    pub tested_versions: Vec<String>,
    pub steps: Vec<Step>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub combinations: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<Parameter>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub open: Option<OpenOutput>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct OpenOutput {
    pub step: String,
    pub json_field: String,
    pub extension: Extension,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Tool {
    macos: String,
    windows: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Step {
    pub id: String,
    args: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    input: Option<StepInput>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    inputs: Option<Vec<NamedInput>>,
    pub timeout_seconds: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StepInput {
    extension: Extension,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NamedInput {
    name: String,
    extension: NamedInputExtension,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Parameter {
    pub name: String,
    pub label: String,
    pattern: String,
    max_length: usize,
}

impl Parameter {
    fn compile(&self) -> Result<Regex, String> {
        if !parameter_name(&self.name)
            || !(1..=60).contains(&self.label.chars().count())
            || super::dialogs::display_text(&self.label, 60) != self.label
            || !(1..=64).contains(&self.max_length)
            || !self.pattern.starts_with('^')
            || self.pattern.chars().count() > 200
            || !self.pattern.strip_suffix('$').is_some_and(|head| {
                head.bytes().rev().take_while(|byte| *byte == b'\\').count() % 2 == 0
            })
        {
            return Err("A companion parameter needs a safe name, plain label, anchored pattern, and length limit.".into());
        }
        let compile = |pattern: &str| {
            RegexBuilder::new(pattern)
                .size_limit(1024 * 1024)
                .dfa_size_limit(1024 * 1024)
                .build()
                .map_err(|_| "A companion parameter pattern could not be compiled.".to_owned())
        };
        // Reject invalid syntax before wrapping it. An unmatched parenthesis could close the
        // host's group and move an alternative outside the whole-value anchors.
        compile(&self.pattern)?;
        compile(&format!(r"\A(?:{})\z", self.pattern))
    }
}

#[derive(Clone, Copy)]
pub(super) struct Values<'a> {
    pub combination: &'a str,
    pub parameters: Option<&'a Parameters>,
}

#[derive(Debug)]
pub(super) struct RenderedStep {
    pub args: Vec<OsString>,
    pub output: Option<PathBuf>,
    pub reads_previous: bool,
}

enum Arg<'a> {
    Literal(&'a str),
    Placeholder(&'a str, &'a str),
}

fn argument(text: &str) -> Result<Arg<'_>, String> {
    if text.contains('\0') {
        return Err("A companion argument contains NUL.".into());
    }
    let Some((prefix, rest)) = text.split_once('{') else {
        return if text.contains('}') {
            Err("Invalid companion placeholder.".into())
        } else {
            Ok(Arg::Literal(text))
        };
    };
    let name = rest
        .strip_suffix('}')
        .ok_or("A companion placeholder must end its argument.")?;
    if name.is_empty()
        || name.contains(['{', '}'])
        || (!prefix.is_empty()
            && !prefix.strip_suffix('=').is_some_and(|key| {
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-' | b'.'))
            }))
    {
        return Err(
            "A companion placeholder needs a whole argument or a fixed key= prefix.".into(),
        );
    }
    Ok(Arg::Placeholder(prefix, name))
}

fn parameter(name: &str) -> bool {
    name.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
        && name != "__proto__"
        && name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-'))
}

impl Step {
    pub(super) fn uses_workspace(&self) -> bool {
        self.args
            .iter()
            .any(|arg| matches!(argument(arg), Ok(Arg::Placeholder(_, "workspaceDir"))))
    }
}

impl Pipeline {
    pub(super) fn uses_workspace(&self) -> bool {
        self.steps.iter().any(Step::uses_workspace)
    }

    pub(super) fn tool_path(&self, platform: Platform) -> Result<PathBuf, String> {
        let (path, separators) = match platform {
            Platform::Mac => (&self.tool.macos, &['/'][..]),
            Platform::Windows => (&self.tool.windows, &['/', '\\'][..]),
        };
        let mut result = PathBuf::new();
        for part in path.split(separators) {
            if part.is_empty()
                || matches!(part, "." | "..")
                || part.chars().any(temp_files::unsafe_name_char)
                || (platform == Platform::Windows
                    && (part.ends_with(['.', ' ']) || temp_files::reserved_name(part)))
            {
                return Err(
                    "A companion tool must use a safe relative path inside the app.".into(),
                );
            }
            result.push(part);
        }
        if platform == Platform::Windows
            && !result
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        {
            return Err("A Windows companion tool must be a native .exe.".into());
        }
        Ok(result)
    }

    pub(super) fn input_extension(&self) -> Option<Extension> {
        self.steps
            .iter()
            .find_map(|step| step.input.as_ref().map(|input| input.extension))
    }

    pub(super) fn validate(&self) -> Result<(), String> {
        self.tool_path(Platform::Mac)?;
        self.tool_path(Platform::Windows)?;
        if !id(&self.id)
            || self.tested_versions.is_empty()
            || self.tested_versions.iter().any(|version| {
                version.is_empty()
                    || version.len() > 80
                    || !version.bytes().all(|c| {
                        c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'+' | b'_')
                    })
            })
        {
            return Err("A companion pipeline needs an ID and explicit tested versions.".into());
        }
        if self.steps.first().is_none_or(|step| {
            step.id != "preflight"
                || step.args != ["capabilities", "--json"]
                || step.input.is_some()
                || step.inputs.is_some()
        }) {
            return Err(
                "A companion pipeline must begin with preflight capabilities --json.".into(),
            );
        }
        if self.steps.iter().any(|step| {
            step.input
                .as_ref()
                .is_some_and(|input| input.extension != Extension::Xyz)
        }) {
            return Err("Companion confirmation supports only XYZ input.".into());
        }
        if self
            .steps
            .iter()
            .filter(|step| step.input.is_some() || step.inputs.is_some())
            .count()
            > 1
            || self
                .steps
                .iter()
                .any(|step| step.input.is_some() && step.inputs.is_some())
        {
            return Err("Declare single or named inputs on only one companion step.".into());
        }
        if let Some(inputs) = self.named_inputs() {
            let mut names = BTreeSet::new();
            if !(1..=MAX_NAMED_INPUTS).contains(&inputs.len())
                || inputs.iter().any(|input| {
                    !input_name(&input.name) || !names.insert(input.name.to_ascii_lowercase())
                })
            {
                return Err("Declare up to 32 safe, unique companion input names.".into());
            }
        }
        if self.parameters.len() > MAX_PARAMETERS
            || (self.parameters.is_empty() && self.combinations.is_empty())
        {
            return Err("A companion pipeline requires combinations, parameters, or both.".into());
        }
        let mut names = BTreeSet::new();
        let mut placeholders = Parameters::new();
        for parameter in &self.parameters {
            parameter.compile()?;
            if !names.insert(&parameter.name) {
                return Err("Duplicate companion parameter name.".into());
            }
            // Manifest validation checks the argument structure without inventing a matching value.
            placeholders.insert(parameter.name.clone(), String::new());
        }
        let mut ids = BTreeSet::new();
        let mut time = 0;
        for step in &self.steps {
            if !id(&step.id) || !ids.insert(&step.id) || !(1..=300).contains(&step.timeout_seconds)
            {
                return Err(
                    "A companion step needs a unique ID and a timeout of 1 to 300 seconds.".into(),
                );
            }
            time += step.timeout_seconds;
        }
        if time > 600 {
            return Err("Companion timeouts exceed 600 seconds for the pipeline.".into());
        }
        if let Some(open) = &self.open {
            if open.json_field.len() > 64
                || !parameter(&open.json_field)
                || matches!(open.json_field.as_str(), "constructor" | "prototype")
            {
                return Err("A companion output needs a safe top-level JSON field name.".into());
            }
            let index = self
                .steps
                .iter()
                .position(|step| step.id == open.step && step.id != "preflight")
                .ok_or("A companion output must name a declared step after preflight.")?;
            if !self.steps[..=index].iter().any(Step::uses_workspace) {
                return Err("Use {workspaceDir} at or before the companion output step.".into());
            }
        }
        for (combo, values) in &self.combinations {
            if !id(combo) {
                return Err("Invalid companion combination ID.".into());
            }
            for (name, value) in values {
                if name == "rebuildAs" {
                    if value == combo || !self.combinations.contains_key(value) {
                        return Err("A rebuild must name another declared combination.".into());
                    }
                } else if !parameter(name) || !combination_value(value, 32) {
                    return Err(
                        "A companion parameter must be a safe single value of up to 32 characters."
                            .into(),
                    );
                }
            }
        }
        for combination in self
            .combinations
            .keys()
            .map(String::as_str)
            .chain(self.combinations.is_empty().then_some(""))
        {
            self.validate_render(Values {
                combination,
                parameters: Some(&placeholders),
            })?;
        }
        Ok(())
    }

    fn named_inputs(&self) -> Option<&[NamedInput]> {
        self.steps.iter().find_map(|step| step.inputs.as_deref())
    }

    pub(super) fn validate_candidate(
        &self,
        combination: &str,
        input: &Candidate,
    ) -> Result<(), String> {
        if !self.valid_combination(combination)
            || self.input_extension() != input.input.as_ref().map(|input| input.extension)
        {
            return Err(
                "The companion requires a declared combination and the declared input extension."
                    .into(),
            );
        }
        match (self.named_inputs(), &input.inputs) {
            (Some(declared), Some(provided))
                if declared.len() == provided.len()
                    && declared.iter().all(|input| {
                        provided
                            .get(&input.name)
                            .is_some_and(|value| value.extension == input.extension)
                    }) => {}
            (None, None) => {}
            _ => {
                return Err(
                    "Supply exactly the named inputs declared by the companion pipeline.".into(),
                )
            }
        }

        let values = input.parameters.as_ref();
        if values.map_or(0, Parameters::len) != self.parameters.len() {
            return Err("Supply exactly the parameters declared by the companion pipeline.".into());
        }
        for parameter in &self.parameters {
            let value = values
                .and_then(|values| values.get(&parameter.name))
                .ok_or_else(|| format!("Missing companion parameter \"{}\".", parameter.name))?;
            if !parameter_value(value, parameter.max_length)
                || !parameter.compile()?.is_match(value)
            {
                return Err(format!(
                    "Companion parameter \"{}\" does not match its declaration.",
                    parameter.name
                ));
            }
        }
        self.validate_render(Values {
            combination,
            parameters: values,
        })
    }

    pub(super) fn valid_combination(&self, combination: &str) -> bool {
        if self.combinations.is_empty() {
            combination.is_empty()
        } else {
            self.combinations.contains_key(combination)
        }
    }

    fn validate_render(&self, values: Values<'_>) -> Result<(), String> {
        let mut previous = None;
        let mut previous_id = "";
        for step in &self.steps {
            let rendered = self.render_with(
                step,
                values,
                Path::new("handoff"),
                "cdx_input",
                previous.as_deref(),
                Some(Path::new("workspace")),
            )?;
            if rendered.args.first().is_some_and(|arg| arg == "inspect")
                && (!rendered.reads_previous
                    || previous_id != "build"
                    || step.args.get(1).is_none_or(|arg| arg != "{previousOutput}"))
            {
                return Err(
                    "Inspect requires the declared file from the preceding build step.".into(),
                );
            }
            previous = rendered.output;
            previous_id = &step.id;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn render(
        &self,
        step: &Step,
        combination: &str,
        directory: &Path,
        stem: &str,
        previous: Option<&Path>,
    ) -> Result<RenderedStep, String> {
        self.render_with(
            step,
            Values {
                combination,
                parameters: None,
            },
            directory,
            stem,
            previous,
            None,
        )
    }

    pub(super) fn render_with(
        &self,
        step: &Step,
        values: Values<'_>,
        directory: &Path,
        stem: &str,
        previous: Option<&Path>,
        workspace: Option<&Path>,
    ) -> Result<RenderedStep, String> {
        if !self.valid_combination(values.combination) {
            return Err("Choose a declared companion combination.".into());
        }
        let combination = self.combinations.get(values.combination);
        let mut rendered = RenderedStep {
            args: Vec::new(),
            output: None,
            reads_previous: false,
        };
        for text in &step.args {
            let (prefix, name) = match argument(text)? {
                Arg::Literal(literal) => {
                    rendered.args.push(literal.into());
                    continue;
                }
                Arg::Placeholder(prefix, name) => (prefix, name),
            };
            let mut arg = OsString::from(prefix);
            match name {
                "inputDir" if self.input_extension().is_some() || self.named_inputs().is_some() => {
                    arg.push(directory)
                }
                "inputStem" if self.input_extension().is_some() => arg.push(stem),
                "workspaceDir" => {
                    arg.push(workspace.ok_or("The companion workspace is unavailable.")?);
                }
                _ if name.strip_prefix("inputStem.").is_some_and(|stem| {
                    self.named_inputs()
                        .is_some_and(|inputs| inputs.iter().any(|input| input.name == stem))
                }) =>
                {
                    arg.push(&name["inputStem.".len()..])
                }
                _ if name.starts_with("param.") => {
                    let value = values
                        .parameters
                        .and_then(|values| values.get(&name["param.".len()..]))
                        .ok_or("The companion placeholder needs a declared parameter value.")?;
                    arg.push(value);
                }
                "previousOutput" => {
                    arg.push(
                        previous.ok_or(
                            "The preceding companion step did not declare an output file.",
                        )?,
                    );
                    rendered.reads_previous = true;
                }
                _ if name.starts_with("outputFile:") => {
                    let ext: Extension = serde_json::from_value(name["outputFile:".len()..].into())
                        .map_err(|_| "A companion output extension is not allowed.")?;
                    let path = directory.join(format!("output-{}.{}", step.id, ext.as_str()));
                    if rendered.output.as_ref().is_some_and(|old| old != &path) {
                        return Err("A companion step can declare only one output file.".into());
                    }
                    arg.push(&path);
                    rendered.output = Some(path);
                }
                _ if name.starts_with("combination.") => {
                    let key = &name["combination.".len()..];
                    let value = combination
                        .and_then(|row| row.get(key))
                        .filter(|value| {
                            key != "rebuildAs" && parameter(key) && combination_value(value, 32)
                        })
                        .ok_or(
                            "The companion placeholder needs a declared, safe combination value.",
                        )?;
                    arg.push(value);
                }
                _ => {
                    return Err(
                        "An app companion argument contains an undeclared placeholder.".into(),
                    )
                }
            }
            rendered.args.push(arg);
        }
        Ok(rendered)
    }

    pub(super) fn digest(&self) -> String {
        let mut canonical = serde_json::to_value(self).expect("serializable pipeline");
        canonical.sort_all_objects();
        format!("{:x}", Sha256::digest(canonical.to_string().as_bytes()))
    }

    pub(super) fn describe(&self, platform: Platform) -> Result<String, String> {
        let path = self.tool_path(platform)?;
        let tool = path
            .file_name()
            .ok_or("The companion tool is missing.")?
            .to_string_lossy();
        Ok(self
            .steps
            .iter()
            .map(|step| format!("{tool} {}", step.args.join(" ")))
            .collect::<Vec<_>>()
            .join("\n"))
    }
}

#[derive(Clone, Copy)]
pub(super) enum OpenRoute {
    Document,
    StartupArgument,
}

pub(super) fn companion_open_command(
    platform: Platform,
    app: &Path,
    executable: &Path,
    file: &Path,
    workspace_output: bool,
    running: impl FnOnce() -> bool,
) -> (PathBuf, Vec<OsString>) {
    let route = if platform == Platform::Mac && workspace_output && !running() {
        OpenRoute::StartupArgument
    } else {
        OpenRoute::Document
    };
    open_command(platform, app, executable, file, route)
}

pub(super) fn open_command(
    platform: Platform,
    app: &Path,
    executable: &Path,
    file: &Path,
    route: OpenRoute,
) -> (PathBuf, Vec<OsString>) {
    match platform {
        Platform::Mac => (
            PathBuf::from("/usr/bin/open"),
            vec![
                "-a".into(),
                app.into(),
                match route {
                    OpenRoute::Document => "--",
                    OpenRoute::StartupArgument => "--args",
                }
                .into(),
                file.into(),
            ],
        ),
        // The verified executable receives the file in both cases. A running single-instance
        // Windows app uses its own open-document forwarding for the second invocation.
        Platform::Windows => (executable.to_owned(), vec![file.into()]),
    }
}
