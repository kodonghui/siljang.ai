// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const examples = api.paths["/owner/orders/{orderId}"].get.responses;
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
const example = (name:string)=>structuredClone(examples[200].content["application/json"].examples[name].value);
let response:Response;
const json = (v:unknown,status=200)=>new Response(JSON.stringify(v),{status});
beforeEach(()=>{
 response=json(example("confirmed"));
 vi.stubGlobal("fetch",vi.fn(async(input:unknown)=>String(input)==="/api/owner/me"?json(profile):response.clone()));
});
afterEach(()=>{cleanup();for(const node of document.querySelectorAll("[data-announcer]"))node.remove();vi.unstubAllGlobals()});
function open(id=example("confirmed").orderId){
 return render(<MemoryRouter initialEntries={[`/owner/orders/${id}`]}><Routes>
  <Route path="/owner/login" element={<h1>로그인</h1>}/>
  <Route path="/owner/*" element={<OwnerArea/>}/>
 </Routes></MemoryRouter>);
}
it.each(["custom_requested","confirmed","changed","remake","custom_no_answer"])("API-045 %s",async name=>{
 const order=example(name); response=json(order);open(order.orderId);
 await screen.findByText(order.orderNo,{exact:true});
 for(const heading of ["주문 내용","결제","제작","변경·신고·환불"]) expect(screen.getByText(heading,{exact:true})).toBeTruthy();
 if(name==="custom_requested") expect(screen.getByText("남은 자리 0 / 하루 최대 5")).toBeTruthy();
 if(name==="custom_no_answer") expect(screen.getByText("답 없어 닫힘",{exact:true})).toBeTruthy();
 if(name==="remake") expect(screen.getByText("재제작",{exact:true})).toBeTruthy();
 if(name==="changed"){
  fireEvent.click(screen.getByRole("button",{name:"이전 버전 보기"}));
  expect(screen.getByLabelText("주문 내용 버전")).toBeTruthy();
 }
});
it.each([[401,"unauthenticated","로그인"],[404,"not_found","찾을 수 없어요"],[500,"internal","문제가 생겼어요. 다시 시도해 주세요"]] as const)("API-045 %s",async(status,code,label)=>{
 response=json({status,code,traceId:"0123456789abcdef0123456789abcdef"},status);open();
 expect(await screen.findByText(label)).toBeTruthy();
});
it("다른 주문 응답을 화면에 보이지 않는다",async()=>{
 response=json(example("custom_requested"));open();
 await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
 expect(screen.queryByText(example("custom_requested").details[0].customerName)).toBeNull();
});
