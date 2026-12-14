from urllib.parse import urlparse

from langchain_openai import ChatOpenAI

from agents.utils.usage import current_meter
from schemas.provider import ProviderConfig

_OFFICIAL_DEEPSEEK_HOST = "api.deepseek.com"


def _is_official_deepseek(base_url: str) -> bool:
    """只有官方接口才确定支持 thinking 开关；中转站会严格校验，不支持就返回 400。"""
    try:
        return (urlparse(base_url).hostname or "").lower() == _OFFICIAL_DEEPSEEK_HOST
    except ValueError:
        return False


def choose_llm(
    provider: ProviderConfig,
    *,
    temperature: float | None = None,
    timeout: float | None = None,
    max_retries: int | None = None,
    minimal: bool = False,
):
    """按供应商配置构造 ChatOpenAI。

    temperature / timeout / max_retries 是可选覆盖：解析流程里的章节分类要求
    确定性（temperature=0）；市场洞察这类长流水线要设超时，避免供应商卡住
    时整轮调研无限期停在「生成计划」。

    minimal=True 时只发最基础的请求参数，用于连通性测试：不附带 DeepSeek 的
    tool_choice / thinking 等扩展字段，避免中转站严格校验时直接报 400。
    """
    model = provider.model
    overrides: dict = {}
    if temperature is not None:
        overrides["temperature"] = temperature
    if timeout is not None:
        overrides["timeout"] = timeout
    if max_retries is not None:
        overrides["max_retries"] = max_retries

    # 自定义 base_url 时 ChatOpenAI 默认关闭流式 usage；显式打开后，
    # 流式调用也能在回调里拿到 token 数。
    overrides["stream_usage"] = True
    meter = current_meter()
    if meter is not None:
        overrides["callbacks"] = [meter]

    if "deepseek" in (model or "").lower() and not minimal:
        deepseek_kwargs: dict = {"model_kwargs": {"tool_choice": "auto"}}
        # thinking 是 DeepSeek 官方扩展：官网会接受，但中转站可能校验模型是否
        # 支持关闭推理，不支持时直接 400（例如 deepseek-flash）。只对官方域名发送。
        if _is_official_deepseek(provider.baseUrl):
            deepseek_kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
        return ChatOpenAI(
            model=model,
            base_url=provider.baseUrl,
            api_key=provider.apiKey,
            **deepseek_kwargs,
            **overrides,
        )

    return ChatOpenAI(
        model=model,
        base_url=provider.baseUrl,
        api_key=provider.apiKey,
        **overrides,
    )
