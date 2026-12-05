class LibraryError(Exception):
    """A sanitized library error suitable for the plugin's public response."""

    def __init__(self, code: str, message: str, uncertain: bool = False):
        super().__init__(message)
        self.code = code
        self.uncertain = uncertain


def invalid(message="查询或提交参数不正确。"):
    return LibraryError("INVALID_QUERY", message)


def malformed(message="图书馆返回的数据格式异常。"):
    return LibraryError("UPSTREAM_FORMAT", message)


def expired():
    return LibraryError("AUTH_EXPIRED", "登录已失效，请重新登录。")


def unconfirmed(error=None):
    code = "AUTH_EXPIRED" if error and error.code == "AUTH_EXPIRED" else "ACTION_UNCONFIRMED"
    return LibraryError(code, "提交结果暂未核实，请先刷新列表检查，避免重复操作。", uncertain=True)
