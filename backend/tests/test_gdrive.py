from app.services.gdrive import (
    is_supported_drive_file,
    parse_folder_ids,
    select_new_drive_files,
)

EXTS = [".pdf", ".docx", ".jpg", ".jpeg", ".png"]


class TestIsSupportedDriveFile:
    def test_pdf_by_extension(self):
        assert is_supported_drive_file({"name": "contract.PDF", "mimeType": "application/pdf"}, EXTS)

    def test_docx_by_extension(self):
        assert is_supported_drive_file({"name": "agreement.docx", "mimeType": "x"}, EXTS)

    def test_google_doc_exported_as_pdf(self):
        meta = {"name": "MSA", "mimeType": "application/vnd.google-apps.document"}
        assert is_supported_drive_file(meta, EXTS)

    def test_google_doc_skipped_when_pdf_not_supported(self):
        meta = {"name": "MSA", "mimeType": "application/vnd.google-apps.document"}
        assert not is_supported_drive_file(meta, [".docx"])

    def test_folders_are_not_files(self):
        assert not is_supported_drive_file(
            {"name": "2025", "mimeType": "application/vnd.google-apps.folder"}, EXTS
        )

    def test_unsupported_extension_skipped(self):
        assert not is_supported_drive_file({"name": "notes.txt", "mimeType": "text/plain"}, EXTS)

    def test_google_sheet_skipped(self):
        assert not is_supported_drive_file(
            {"name": "budget", "mimeType": "application/vnd.google-apps.spreadsheet"}, EXTS
        )


class TestSelectNewDriveFiles:
    def test_filters_already_imported(self):
        existing = {"a", "b"}
        files = [{"id": "a"}, {"id": "c"}, {"id": "d"}]
        assert [f["id"] for f in select_new_drive_files(existing, files)] == ["c", "d"]

    def test_all_new_when_nothing_imported(self):
        files = [{"id": "x"}, {"id": "y"}]
        assert len(select_new_drive_files(set(), files)) == 2

    def test_none_new_when_all_imported(self):
        files = [{"id": "x"}]
        assert select_new_drive_files({"x"}, files) == []


class TestParseFolderIds:
    def test_newline_separated(self):
        assert parse_folder_ids("id1\nid2\n") == ["id1", "id2"]

    def test_comma_separated(self):
        assert parse_folder_ids("id1, id2") == ["id1", "id2"]

    def test_mixed_and_blank_lines(self):
        assert parse_folder_ids(" id1 \n\n id2 , id3 ") == ["id1", "id2", "id3"]

    def test_empty(self):
        assert parse_folder_ids("") == []
