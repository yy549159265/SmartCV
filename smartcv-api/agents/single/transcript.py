"""语音识别文字后处理：一次无状态 LLM 调用。

提示词由用户在「模拟面试设置」里维护，识别文字作为用户输入交给模型。
后端不做额外改写：模型返回空内容或调用失败时，前端回退到原始识别文字。
日志只记录字数，不打印识别内容。
"""

import logging

from langchain_core.messages import HumanMessage, SystemMessage

from agents.utils.choose_llm import choose_llm
from schemas.provider import ProviderConfig

logger = logging.getLogger("smartcv")


def _content_text(content: object) -> str:
    """兼容字符串与分块内容，取出模型回复的纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    return str(content or "")


def run_transcript_postprocess(
    provider: ProviderConfig,
    text: str,
    prompt: str,
    session_id: str | None = None,
) -> str:
    """按用户提示词纠正语音识别文字；输入为空或没给提示词时原样返回。"""
    source = (text or "").strip()
    if not source:
        return ""

    system_prompt = (prompt or "").strip()
    if not system_prompt:
        return text

    llm = choose_llm(provider, temperature=0.1, timeout=40, max_retries=1)
    reply = llm.invoke(
        [
            SystemMessage(content=system_prompt),
            HumanMessage(content=source),
        ]
    )
    cleaned = _content_text(getattr(reply, "content", "")).strip()
    logger.info(
        "asr postprocess session=%s 输入=%d字 输出=%d字",
        session_id,
        len(source),
        len(cleaned),
    )
    return cleaned or text
