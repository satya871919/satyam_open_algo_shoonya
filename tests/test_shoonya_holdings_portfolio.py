"""Tests for Shoonya holdings mapping and Portfolio Analyzer parsing."""

from broker.shoonya.mapping.order_data import transform_holdings_data
from portfolio.holdings import holdings_summary, parse_holdings


def test_shoonya_holdings_include_usable_prices_for_portfolio_analyzer():
    raw_shoonya_holdings = [
        {
            "stat": "Ok",
            "exch_tsym": [
                {"exch": "BSE", "tsym": "RELIANCE"},
                {"exch": "NSE", "tsym": "RELIANCE"},
            ],
            "holdqty": "10",
            "btstqty": "0",
            "brkcolqty": "0",
            "unplgdqty": "0",
            "benqty": "0",
            "npoadqty": "0",
            "dpqty": "0",
            "usedqty": "0",
            "upldprc": "2500.50",
            "s_prdt_ali": "CNC",
        },
        {
            "stat": "Ok",
            "exch_tsym": [
                {"exch": "BSE", "tsym": "TCS"},
            ],
            "holdqty": "5",
            "upldprc": "3800.00",
            "c": "3900.00",
            "s_prdt_ali": "CNC",
        },
    ]

    transformed = transform_holdings_data(raw_shoonya_holdings)
    assert len(transformed) == 2

    assert transformed[0]["symbol"] == "RELIANCE"
    assert transformed[0]["exchange"] == "NSE"
    assert transformed[0]["quantity"] == 10
    assert transformed[0]["average_price"] == 2500.50
    assert transformed[0]["last_price"] == 2500.50

    assert transformed[1]["symbol"] == "TCS"
    assert transformed[1]["exchange"] == "BSE"
    assert transformed[1]["quantity"] == 5
    assert transformed[1]["average_price"] == 3800.00
    assert transformed[1]["last_price"] == 3900.00

    parsed = parse_holdings(transformed)
    assert len(parsed) == 2

    summary = holdings_summary(parsed)
    assert summary["current"] == 10 * 2500.50 + 5 * 3900.00
    assert len(summary["holdings"]) == 2
