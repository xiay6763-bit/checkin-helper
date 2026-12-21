#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\签到助手"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

[Setup]
AppId={{B4A9C7E2-5D31-4F8A-9C1E-7B2D6E8A4F10}
AppName=签到助手
AppVersion={#AppVersion}
AppVerName=签到助手 {#AppVersion}
AppPublisher=xiay6763-bit
AppPublisherURL=https://github.com/xiay6763-bit/checkin-helper
AppSupportURL=https://github.com/xiay6763-bit/checkin-helper/issues
AppUpdatesURL=https://github.com/xiay6763-bit/checkin-helper/releases
DefaultDirName={localappdata}\Programs\CheckinHelper
DefaultGroupName=签到助手
DisableProgramGroupPage=yes
LicenseFile=..\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename=CheckinHelper-Setup-{#AppVersion}
SetupIconFile=..\app\icon.ico
UninstallDisplayIcon={app}\签到助手.exe
UninstallDisplayName=签到助手
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
CloseApplications=yes
CloseApplicationsFilter=签到助手.exe
RestartApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\签到助手"; Filename: "{app}\签到助手.exe"
Name: "{autodesktop}\签到助手"; Filename: "{app}\签到助手.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\签到助手.exe"; Description: "{cm:LaunchProgram,签到助手}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
  LegacyDataDir: String;
  Remaining: String;
  Form: TSetupForm;
  HintText: TNewStaticText;
  RemoveCheck: TNewCheckBox;
  OkButton: TNewButton;
begin
  if (CurUninstallStep = usPostUninstall) and (not UninstallSilent) then
  begin
    DataDir := ExpandConstant('{userappdata}\CheckinHelper');
    LegacyDataDir := ExpandConstant('{userappdata}\AnyRouterCheckin');
    if DirExists(DataDir) or DirExists(LegacyDataDir) then
    begin
#if VER >= 0x06060000
      Form := CreateCustomForm(430, 168, False, False);
#else
      Form := CreateCustomForm;
      Form.ClientWidth := ScaleX(430);
      Form.ClientHeight := ScaleY(168);
#endif
      try
        Form.Caption := '签到助手 - 卸载选项';
        Form.BorderStyle := bsDialog;
        Form.Position := poScreenCenter;

        HintText := TNewStaticText.Create(Form);
        HintText.Parent := Form;
        HintText.Left := ScaleX(20);
        HintText.Top := ScaleY(18);
        HintText.Width := ScaleX(390);
        HintText.WordWrap := True;
        HintText.Caption :=
          '主程序已卸载。默认会保留本地账号配置、登录会话与签到记录，方便日后重新安装时继续使用。';

        RemoveCheck := TNewCheckBox.Create(Form);
        RemoveCheck.Parent := Form;
        RemoveCheck.Left := ScaleX(20);
        RemoveCheck.Top := ScaleY(74);
        RemoveCheck.Width := ScaleX(390);
        RemoveCheck.Height := ScaleY(24);
        RemoveCheck.Checked := False;
        RemoveCheck.Caption := '同时删除本地账号数据和设置（不可恢复）';

        OkButton := TNewButton.Create(Form);
        OkButton.Parent := Form;
        OkButton.Left := Form.ClientWidth - ScaleX(96);
        OkButton.Top := Form.ClientHeight - ScaleY(40);
        OkButton.Width := ScaleX(76);
        OkButton.Height := ScaleY(24);
        OkButton.Caption := '完成';
        OkButton.ModalResult := mrOk;
        OkButton.Default := True;

        if (Form.ShowModal = mrOk) and RemoveCheck.Checked then
        begin
          Remaining := '';
          if DirExists(DataDir) then
          begin
            if (not DelTree(DataDir, True, True, True)) and DirExists(DataDir) then
              Remaining := DataDir;
          end;
          if DirExists(LegacyDataDir) then
          begin
            if (not DelTree(LegacyDataDir, True, True, True)) and DirExists(LegacyDataDir) then
            begin
              if Remaining <> '' then
                Remaining := Remaining + #13#10 + LegacyDataDir
              else
                Remaining := LegacyDataDir;
            end;
          end;
          if Remaining <> '' then
          begin
            MsgBox(
              '部分本地数据文件正在被占用，未能完全删除。请关闭相关浏览器窗口后手动删除：' + #13#10 + Remaining,
              mbInformation,
              MB_OK
            );
          end;
        end;
      finally
        Form.Free;
      end;
    end;
  end;
end;
