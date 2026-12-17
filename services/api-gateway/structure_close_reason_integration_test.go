//go:build integration

package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	"sis/pkg/trader"
)

func TestStructureCloseReasonBackfill(t *testing.T) {
	s:=newTestServer(t)
	ctx:=context.Background()
	owner:=createWHUser(t,s,"structure-reasons")
	account:=createTestAccount(t,s,owner)
	bot:=createTestBot(t,s,owner,"Rebound-Bot",false)
	for i,result:=range []string{"closed","closed","closed","tp"} {
		_,err:=s.pool.Exec(ctx,`INSERT INTO bot_structure_trades
		 (entry_link,bot_id,account_id,symbol,candle_open,notional,manual,state,trade)
		 VALUES ($1,$2,$3,$4,$5,10,false,'closed','{}')`,fmt.Sprintf("entry%d",i),bot,account,fmt.Sprintf("TEST%dUSDT",i),time.Now())
		if err!=nil { t.Fatal(err) }
		_,err=s.pool.Exec(ctx,`INSERT INTO trade_history
		 (owner_id,account_id,symbol,category,direction,cycle_num,result,source,qty,avg_entry,exit_price,
		  opened_at,closed_at,bybit_close_order_id,structure_entry_link)
		 VALUES ($1,$2,$3,'linear','short',0,$4,'strategy',1,10,9,$5,$5,$6,$7)`,
		 owner,account,fmt.Sprintf("TEST%dUSDT",i),result,time.Now(),fmt.Sprintf("close%d",i),fmt.Sprintf("entry%d",i))
		if err!=nil { t.Fatal(err) }
	}
	syncer:=NewClosedPnlSyncer(s.pool,testEncKey)
	calls:=0
	lookup:=func(_ context.Context,_ trader.Credentials,_,symbol,_ string,_ time.Time)(string,error){
		calls++
		switch symbol { case "TEST0USDT": return "tp",nil; case "TEST1USDT": return "sl",nil }
		return "",nil
	}
	accountInfo:=closedPnlAccount{id:account,ownerID:owner,exchange:"bybit"}
	for i:=0;i<3;i++ { syncer.resolveStructureCloseReasons(ctx,accountInfo,trader.Credentials{},lookup) }
	if calls!=3 { t.Fatalf("lookups=%d, want 3",calls) }
	for symbol,want:=range map[string]string{"TEST0USDT":"tp","TEST1USDT":"sl","TEST2USDT":"closed","TEST3USDT":"tp"} {
		var got string
		if err:=s.pool.QueryRow(ctx,`SELECT result FROM trade_history WHERE account_id=$1 AND symbol=$2`,account,symbol).Scan(&got); err!=nil || got!=want {
			t.Fatalf("%s got %q want %q err=%v",symbol,got,want,err)
		}
	}
}
