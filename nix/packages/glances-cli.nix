{ glances }:
glances.overridePythonAttrs (old: {
  postPatch = (old.postPatch or "") + ''
    substituteInPlace glances/__init__.py \
      --replace-fail '__version__ = "5.0.0"' '__version__ = "${old.version}"'
  '';
  # Assumes consecutive events finish within one second; flaky under build load.
  disabledTests = (old.disabledTests or [ ]) ++ [ "test_019_events" ];
})
