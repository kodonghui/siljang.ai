"""합성 입력으로 실제 로컬 Streamable HTTP 클라이언트를 확인합니다."""

import argparse
import asyncio
import json
from importlib.metadata import version
from urllib.parse import urlparse

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

NAMES = {
    "get_shop_info", "get_quote", "check_date", "hold_slot",
    "create_order_request", "escalate_to_owner", "get_request_status",
}
PICKUP = {"date": "2026-12-04", "time": "15:00"}
SELECTION = {"size": "1호", "flavor": "초코", "options": ["딸기 추가"]}


async def scenarios(call, strips_none=False):
    async def tool(tool_name, **args):
        result = await call(tool_name, args)
        assert not result.isError, tool_name
        data = json.loads(result.content[0].text)
        assert result.structuredContent == data, tool_name
        return data

    shop = await tool("get_shop_info")
    assert shop["demo_reference_date"] == "2026-12-01"
    assert shop["demo_reference_weekday"] == 2
    quote = await tool("get_quote", **SELECTION, lettering="생일 축하해")
    assert quote["amount"] == 49500
    assert (await tool("check_date", **PICKUP))["available"]
    hold = await tool("hold_slot", **PICKUP)
    assert hold["status"] == "held"
    order = await tool(
        "create_order_request", **SELECTION, hold_id=hold["id"],
        name="시연 손님", contact="010-0000-1234", lettering="생일 축하해", excluded_ingredients=[],
    )
    assert order["status"] == "pending_owner" and order["amount"] == quote["amount"]
    assert (await tool("get_request_status", id=order["id"]))["status"] == "pending_owner"
    decision = await tool("get_request_status", id=order["id"])
    assert decision["status"] == "accepted" and decision["id"] == order["id"]
    assert decision["answer_code"] == "ORDER_ACCEPTED"
    assert order["lettering_length"] == len("생일 축하해")
    print("레터링 주문과 수락: 통과")

    closed = await tool("check_date", date="2026-12-05", time="15:00")
    assert closed["status"] == "closed"
    assert [slot["date"] for slot in closed["alternatives"]] == ["2026-12-04", "2026-12-03", "2026-12-02"]
    unavailable = await tool("hold_slot", date="2026-12-05", time="15:00")
    assert unavailable["error"]["code"] == "SLOT_UNAVAILABLE"
    assert unavailable["alternatives"] == closed["alternatives"]
    assert (await tool("hold_slot", **closed["alternatives"][0]))["status"] == "held"
    print("마감일과 대안, 가예약: 통과")

    handoff = await tool("escalate_to_owner", reason="edibility", topic="allergy")
    assert handoff["reason"] == "edibility"
    assert (await tool("get_request_status", id=handoff["id"]))["status"] == "pending_owner"
    decision = await tool("get_request_status", id=handoff["id"])
    assert decision["status"] == "declined" and decision["answer_code"] == "ALLERGY_CHECK_REQUIRED"
    print("알레르기 인계: 통과")

    base = dict(SELECTION, hold_id=hold["id"], name="시연 손님", contact="010-0000-1234")
    none = await tool("create_order_request", **base, lettering="없음", excluded_ingredients=[])
    assert none["status"] == "pending_owner" and none["amount"] == 46500
    assert none["lettering_length"] == 0 and not none["lettering_included"]
    assert (await tool("get_quote", **SELECTION, lettering="없음"))["amount"] == none["amount"]
    assert (await tool("get_quote", size="등록되지 않은 크기", flavor="초코"))["error"]["code"] == "OUTSIDE_PRICE_LIST"
    print("없음 입력 및 업무 결과: 통과")


async def main(url, lfx):
    print("Python MCP SDK", version("mcp"))
    if lfx:
        from lfx.base.mcp.util import (
            MCPStreamableHttpClient, create_input_schema_from_json_schema, create_tool_coroutine,
        )

        print("lfx", version("lfx"))
        client = MCPStreamableHttpClient()
        try:
            tools = await client.connect_to_server(url, allow_sse_fallback=False)
            by_name = {
                tool.name: create_tool_coroutine(
                    tool.name, create_input_schema_from_json_schema(tool.inputSchema), client,
                )
                for tool in tools
            }
            assert set(by_name) == NAMES
            print("lfx 연결 및 도구 목록 7개: 통과")

            async def call(name, args):
                return await by_name[name](**args)

            await scenarios(call, strips_none=True)
        finally:
            await client.disconnect()
    else:
        async with streamable_http_client(url) as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                init = await session.initialize()
                assert init.serverInfo.name == "siljang-bma"
                assert {tool.name for tool in (await session.list_tools()).tools} == NAMES
                print("Streamable HTTP 초기화 및 도구 목록 7개: 통과")
                await scenarios(session.call_tool)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:18787/mcp")
    parser.add_argument("--lfx", action="store_true")
    inputs = parser.parse_args()
    assert urlparse(inputs.url).hostname in {"127.0.0.1", "localhost", "::1"}, "로컬 시험 전용"
    asyncio.run(main(inputs.url, inputs.lfx))
